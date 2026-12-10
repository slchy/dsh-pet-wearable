/**
 * 后台播报的结算契约：失败退避、打断 / 清空、活动条结局与断连边界。
 *
 * 生产接线（`AnnounceScheduler`）：
 * - `speakAnnounce` 抛错时只报一次：优先 `onAnnounceFailed`，未接才用
 *   `onAnnounceError`；失败不是结算，条目留在队首按播报空窗退避；
 * - `clearAnnounce()` 立即结算队列里**尚未开始**且带 `taskId` 的条目：优先
 *   `onAnnounceDropped`，未接才用 `onAnnounceSettled(item, 'dropped')`；
 * - 已出队的活动条由自己的尝试结局结算：从未出声的恰好补一次 `dropped`；
 *   已出声的保持 `spoken` / `interrupted`，clear 不得改写或重复结算；
 * - clear 后旧尝试不得排回队首、不得在后续空窗重试；
 * - `dispose()` 是断连收尾，不是用户 clear：不结算 `dropped`，只同步收敛状态。
 *
 * 时间全走 {@link VirtualClock}，`DialogRuntime` 是生产那一份。Live 投递账只经
 * `reduceLiveSession` / `projectOmniSnapshot`，不另写投影。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ANNOUNCE_QUIET_MS } from '../src/app/announce-scheduler.ts';
import type { AnnounceItem, AnnounceMic, DialogOptions } from '../src/app/dialog.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import type { DeviceCall, DeviceCapabilities } from '../src/devices/primitives.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
  type LiveTaskDelivery,
} from '../src/pipelines/live-session-store.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentProvider, BackgroundTaskReport, TtsProvider } from '../src/providers.ts';
import type { DownlinkSink } from '../src/transport.ts';

/** 播报安静窗取自共享调度器。 */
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
  readonly mic?: boolean;
  readonly awaitMicOpen?: (timeoutMs: number) => Promise<boolean>;
  readonly cancelAnnounce?: () => void;
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
  readonly onAnnounce?: (pending: boolean, spoken: boolean) => void;
  readonly onDeviceCall?: (call: DeviceCall) => void;
  readonly log?: (line: string) => void;
}

/** 真实 `DialogRuntime`，只替换本测试关心的播报口。 */
function makeRuntime(clock: VirtualClock, hooks: RuntimeHooks): DialogRuntime {
  const mic: AnnounceMic | undefined = hooks.mic === true
    ? {
      listenStart: true,
      micOpenTimeoutMs: 1_500,
      listenMs: 3_000,
      call: (call: DeviceCall) => { hooks.onDeviceCall?.(call); },
      awaitMicOpen: hooks.awaitMicOpen ?? (async () => true),
    }
    : undefined;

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
    speakAnnounce: hooks.speakAnnounce,
    ...(hooks.cancelAnnounce === undefined ? {} : { cancelAnnounce: hooks.cancelAnnounce }),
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
    env: {
      call: (call: DeviceCall) => {
        hooks.onDeviceCall?.(call);
        return true;
      },
      assemble: () => {},
      end: () => {},
      ...(hooks.onAnnounce === undefined ? {} : { onAnnounce: hooks.onAnnounce }),
      ...(mic === undefined ? {} : { announceMic: mic }),
    },
    log: hooks.log ?? (() => {}),
  });
}

/** 让虚拟时间真的走过，期间排空微任务并触发到点的定时器。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * Live 投递账。只调用 `live-session-store` 的公开纯函数：
 * `task.completed` 造出 pending 条目，`announce.settled` 写结局，快照由
 * `projectOmniSnapshot` 投影。
 */
class LiveLedger {
  private current: LiveSessionState = initialLiveSessionState();
  readonly settlements: Array<{ readonly taskId: string; readonly outcome: string }> = [];

  snapshot(): string {
    return projectOmniSnapshot(this.current);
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

  delivered(taskId: string): LiveTaskDelivery | undefined {
    return this.current.tasks[taskId]?.delivered;
  }

  settle(item: AnnounceItem, outcome: 'spoken' | 'interrupted' | 'dropped'): void {
    const taskId = item.taskId;
    if (taskId === undefined) return;
    this.settlements.push({ taskId, outcome });
    const event: LiveSessionEvent = {
      type: 'announce.settled',
      taskId,
      outcome,
      ...(item.query === undefined ? {} : { query: item.query }),
      summary: item.speech,
    };
    this.current = reduceLiveSession(this.current, event).state;
  }
}

interface DropRecorder {
  readonly ids: string[];
  readonly record: (item: AnnounceItem) => void;
}

/** 每条 dropped 只记一次；专用口与通用口各自单独接线，不并绑。 */
function dropRecorder(ledger: LiveLedger): DropRecorder {
  const ids: string[] = [];
  const record = (item: AnnounceItem): void => {
    ids.push(item.taskId ?? item.speech);
    ledger.settle(item, 'dropped');
  };
  return { ids, record };
}

/** 快照里某一行的全文（按 `任务 <id> |` 精确定位，别让 id 前缀串行）。 */
function lineOf(snapshot: string, taskId: string): string {
  return snapshot
    .split('\n')
    .find((line) => line.includes(`任务 ${taskId} |`)) ?? '';
}

// ---------------------------------------------------------------- 失败与退避

test(
  'speakAnnounce 抛错：onAnnounceFailed 恰好一次，不产生 unhandledRejection，退避成功后才继续下一条',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const attempts: string[] = [];
    const failures: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const runtime = makeRuntime(clock, {
      onAnnounceFailed: (item, error) => {
        failures.push(`${item.speech}:${error.message}`);
      },
      speakAnnounce: async (item) => {
        attempts.push(item.speech);
        const seen = attempts.filter((speech) => speech === item.speech).length;
        if (item.speech === '第一条失败' && seen === 1) {
          throw new Error('第一条第一次播报失败');
        }
        return 'spoken';
      },
    });

    try {
      runtime.enqueueAnnounce({ speech: '第一条失败', taskId: 'a' });
      runtime.enqueueAnnounce({ speech: '第二条正常', taskId: 'b' });
      await clock.drain();
      // rejection 的投递在微任务里；drain 已经排空，这里再让一拍更稳。
      await Promise.resolve();

      assert.deepEqual(
        unhandled,
        [],
        'speakAnnounce rejection 必须被 flushAnnounce 接住，不能漏成 unhandledRejection',
      );
      assert.deepEqual(
        attempts,
        ['第一条失败'],
        '失败条目应留在队首：后一条不能越过它先播，也不能因为失败被丢弃',
      );
      assert.deepEqual(
        failures,
        ['第一条失败:第一条第一次播报失败'],
        'onAnnounceFailed 必须恰好报一次，且不能与 onAnnounceError 双触发',
      );

      await advance(clock, 50);
      assert.deepEqual(
        attempts,
        ['第一条失败'],
        '失败后不能在同一空窗内原地紧密重试',
      );

      await advance(clock, 5_000);
      assert.deepEqual(
        attempts,
        ['第一条失败', '第一条失败', '第二条正常'],
        '退避后先重试失败条目；只有它 success 后才轮到下一条',
      );
      assert.equal(failures.length, 1, '重试成功之后不应再报失败');
      assert.equal(runtime.idle, true, '全部播完后队列应收干净');
      assert.deepEqual(unhandled, [], '重试成功之后也不该冒出迟到的 unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      runtime.dispose();
    }
  },
);

test(
  'speakAnnounce 抛错且只接 onAnnounceError：备用出口恰好一次，仍按空窗退避重试',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const attempts: string[] = [];
    const errors: string[] = [];

    const runtime = makeRuntime(clock, {
      onAnnounceError: (item, error) => {
        errors.push(`${item.speech}:${error.message}`);
      },
      speakAnnounce: async (item) => {
        attempts.push(item.speech);
        const seen = attempts.filter((speech) => speech === item.speech).length;
        if (item.speech === '备用口失败' && seen === 1) {
          throw new Error('备用口第一次失败');
        }
        return 'spoken';
      },
    });

    try {
      runtime.enqueueAnnounce({ speech: '备用口失败', taskId: 'e1' });
      runtime.enqueueAnnounce({ speech: '备用口下一条', taskId: 'e2' });
      await clock.drain();

      assert.deepEqual(errors, ['备用口失败:备用口第一次失败']);
      assert.deepEqual(attempts, ['备用口失败']);

      await advance(clock, ANNOUNCE_QUIET_MS - 1);
      assert.deepEqual(attempts, ['备用口失败'], '退避未满不得重试');

      await advance(clock, 1);
      assert.deepEqual(
        attempts,
        ['备用口失败', '备用口失败', '备用口下一条'],
        '备用出口只负责可观测；失败条目仍要退避重试成功后才继续',
      );
      assert.equal(errors.length, 1);
      assert.equal(runtime.idle, true);
    } finally {
      runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- defer / 插话回归

test('defer 不回归：排回队首、不提前念下一条，空窗后按原顺序重试', async () => {
  const clock = new VirtualClock();
  const attempts: string[] = [];
  const logs: string[] = [];
  let n = 0;

  const runtime = makeRuntime(clock, {
    log: (line) => { logs.push(line); },
    speakAnnounce: async (item) => {
      attempts.push(item.speech);
      n += 1;
      return n === 1 ? 'defer' : 'spoken';
    },
  });

  try {
    runtime.enqueueAnnounce('第一条 defer');
    runtime.enqueueAnnounce('第二条正常');
    await clock.drain();

    assert.deepEqual(attempts, ['第一条 defer'], 'defer 必须停住循环，不能接着念下一条');
    assert.ok(
      logs.some((line) => line.includes('排回队首')),
      `defer 应记下排回队首，实际 ${JSON.stringify(logs)}`,
    );

    await advance(clock, 200);
    assert.deepEqual(attempts, ['第一条 defer'], `不足 ${ANNOUNCE_QUIET_MS} ms 不应重试`);

    await advance(clock, 5_000);
    assert.deepEqual(
      attempts,
      ['第一条 defer', '第一条 defer', '第二条正常'],
      '空窗后先重试被推迟的那条，再念后到的',
    );
    assert.equal(runtime.idle, true);
  } finally {
    runtime.dispose();
  }
});

test('插话不回归：partial 立刻掐活动条，剩余条目等空窗，不丢也不连播', async () => {
  const clock = new VirtualClock();
  const attempts: string[] = [];
  let release: (outcome: 'spoken') => void = () => {};
  const active = new Promise<'spoken'>((resolve) => { release = resolve; });
  let cancels = 0;

  const runtime = makeRuntime(clock, {
    cancelAnnounce: () => { cancels += 1; },
    speakAnnounce: async (item) => {
      attempts.push(item.speech);
      if (item.speech === '第一条活动') return active;
      return 'spoken';
    },
  });

  try {
    runtime.enqueueAnnounce('第一条活动');
    runtime.enqueueAnnounce('第二条排队');
    await clock.drain();
    assert.deepEqual(attempts, ['第一条活动']);

    runtime.dispatch({ type: 'partial', text: '等一下' });
    assert.equal(cancels, 1, 'partial 必须在 speakAnnounce 还挂着时就掐活动条');

    release('spoken');
    await clock.drain();
    assert.deepEqual(
      attempts,
      ['第一条活动'],
      '插话之后循环要停，不能立刻接着念第二条',
    );

    await advance(clock, 200);
    assert.deepEqual(attempts, ['第一条活动'], '安静窗未到，第二条不能抢跑');

    await advance(clock, 5_000);
    assert.deepEqual(
      attempts,
      ['第一条活动', '第二条排队'],
      '安静之后第二条仍要播出来，插话不能把它丢掉',
    );
    assert.equal(runtime.idle, true);
  } finally {
    runtime.dispose();
  }
});

// ---------------------------------------------------------------- clear：排队结算

test(
  'clearAnnounce：未开始的 taskId 条目逐条 dropped，活动条目不重复结算，Live 快照不再称未播',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const live = new LiveLedger();
    live.complete('active', '正在念的结论');
    live.complete('q1', '排队结论一');
    live.complete('q2', '排队结论二');

    const attempts: string[] = [];
    const drops = dropRecorder(live);
    let releaseActive: () => void = () => {};
    const activeGate = new Promise<void>((resolve) => { releaseActive = resolve; });

    const runtime = makeRuntime(clock, {
      onAnnounceDropped: drops.record,
      speakAnnounce: async (item) => {
        attempts.push(item.speech);
        if (item.taskId === 'active') {
          // 活动条目由自己的播出结局结算；clear 不能先把它按 dropped 记一次。
          await activeGate;
          live.settle(item, 'interrupted');
          return 'spoken';
        }
        live.settle(item, 'spoken');
        return 'spoken';
      },
    });

    try {
      const activeItem: AnnounceItem = {
        speech: '正在念的结论',
        taskId: 'active',
        query: '活动任务',
      };
      const q1: AnnounceItem = { speech: '排队一', taskId: 'q1', query: '排队一' };
      const q2: AnnounceItem = { speech: '排队二', taskId: 'q2', query: '排队二' };
      const noId: AnnounceItem = { speech: '没有任务号的排队项' };

      runtime.enqueueAnnounce(activeItem);
      await clock.drain();
      assert.deepEqual(attempts, ['正在念的结论'], '活动条目应已进入 speakAnnounce');

      runtime.enqueueAnnounce(q1);
      runtime.enqueueAnnounce(q2);
      runtime.enqueueAnnounce(noId);

      const before = live.snapshot();
      for (const taskId of ['active', 'q1', 'q2']) {
        assert.match(
          lineOf(before, taskId),
          /尚未播报给哥/,
          `清空前 ${taskId} 应仍是 pending，实际快照 ${JSON.stringify(before)}`,
        );
      }

      runtime.clearAnnounce();

      assert.deepEqual(
        [...drops.ids].sort(),
        ['q1', 'q2'],
        '每个尚未开始且带 taskId 的条目必须恰好 dropped 一次；无 taskId 的条目不结算',
      );
      assert.equal(
        drops.ids.includes('正在念的结论'),
        false,
        '活动条目不能因为 clear 被当成「尚未开始」再结算一次',
      );
      assert.equal(
        drops.ids.includes('没有任务号的排队项'),
        false,
        '没有 taskId 的条目不参与 Live 结算，但仍应被清出队列',
      );
      assert.equal(live.delivered('q1'), 'dropped');
      assert.equal(live.delivered('q2'), 'dropped');

      const afterClear = live.snapshot();
      for (const taskId of ['q1', 'q2']) {
        assert.match(
          lineOf(afterClear, taskId),
          /未再播报/,
          `清完后 ${taskId} 的快照行应写「未再播报」，实际 ${JSON.stringify(lineOf(afterClear, taskId))}`,
        );
        assert.doesNotMatch(
          lineOf(afterClear, taskId),
          /尚未播报给哥/,
          `清完后 ${taskId} 不能再被投影成未播`,
        );
      }
      // 活动条目此刻还在播，允许它仍是 pending；清队列不能顺手替它结算。
      assert.match(
        lineOf(afterClear, 'active'),
        /尚未播报给哥/,
        '活动条目还没结束，clear 不应提前改写它的投递状态',
      );
      assert.equal(
        live.settlements.filter((entry) => entry.taskId === 'active').length,
        0,
        '活动条目在 clear 时还没有结局，不能被结算',
      );

      releaseActive();
      await clock.drain();

      assert.deepEqual(
        attempts,
        ['正在念的结论'],
        '清掉的排队条目一个字都不该再交给 speakAnnounce',
      );
      assert.equal(live.delivered('active'), 'interrupted');
      assert.deepEqual(
        live.settlements.filter((entry) => entry.taskId === 'active'),
        [{ taskId: 'active', outcome: 'interrupted' }],
        '活动条目由自己的结局恰好结算一次，不能被 clear 重复结算',
      );
      const finalSnapshot = live.snapshot();
      assert.match(
        lineOf(finalSnapshot, 'active'),
        /播报被打断/,
        `活动条目结束后快照应写「播报被打断」，实际 ${JSON.stringify(lineOf(finalSnapshot, 'active'))}`,
      );
      assert.doesNotMatch(
        lineOf(finalSnapshot, 'active'),
        /尚未播报给哥/,
        '活动条目结束后快照不能还称未播',
      );

      await advance(clock, 5_000);
      assert.deepEqual(
        attempts,
        ['正在念的结论'],
        '清空之后不允许任何排队条目在后续空窗里复活',
      );
    } finally {
      releaseActive();
      runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- clear：活动条结局

test(
  'opening_mic 挂起时 clearAnnounce：从未出声的活动条恰好 dropped 一次，之后不复活',
  { timeout: 10_000 },
  async () => {
    for (const channel of ['onAnnounceDropped', 'onAnnounceSettled'] as const) {
      const clock = new VirtualClock();
      const live = new LiveLedger();
      live.complete('active-mic', '开麦窗口里的结论');

      const micGate = deferred<boolean>();
      const attempts: string[] = [];
      const calls: DeviceCall[] = [];
      const drops = dropRecorder(live);
      const dropHook: Pick<RuntimeHooks, 'onAnnounceDropped' | 'onAnnounceSettled'> =
        channel === 'onAnnounceDropped'
          ? { onAnnounceDropped: drops.record }
          : {
            onAnnounceSettled: (entry, outcome) => {
              if (outcome === 'dropped') drops.record(entry);
            },
          };
      const runtime = makeRuntime(clock, {
        mic: true,
        awaitMicOpen: () => micGate.promise,
        speakAnnounce: async (entry) => {
          attempts.push(entry.taskId ?? entry.speech);
          return 'spoken';
        },
        onDeviceCall: (call) => { calls.push(call); },
        log: () => {},
        ...dropHook,
      });

      const entry: AnnounceItem = {
        speech: '开麦窗口里的结论',
        taskId: 'active-mic',
        query: '开麦测试',
      };

      try {
        runtime.enqueueAnnounce(entry);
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
        assert.equal(live.delivered('active-mic'), 'pending');

        runtime.clearAnnounce();

        // 开麦窗口在 clear 之后才恢复：绝不能因此开念。
        micGate.resolve(true);
        await clock.drain();
        await advance(clock, 5_000);

        assert.deepEqual(
          drops.ids,
          ['active-mic'],
          `${channel} 必须把从未出声的活动条恰好结算一次，实际 ${JSON.stringify(drops.ids)}`,
        );
        assert.equal(
          live.delivered('active-mic'),
          'dropped',
          `LiveSessionState 应结算 dropped，实际 ${String(live.delivered('active-mic'))}`,
        );
        assert.deepEqual(
          attempts,
          [],
          'clearAnnounce 之后开麦窗口恢复也不得再调用 speakAnnounce',
        );
        assert.equal(
          live.settlements.filter((settlement) => settlement.taskId === 'active-mic').length,
          1,
          '活动条只能有一个结算出口，不能专用口与通用口各记一次',
        );
        assert.equal(runtime.idle, true, '清空并结束旧尝试后队列应收干净');
      } finally {
        micGate.resolve(false);
        runtime.dispose();
      }
    }
  },
);

test(
  'speakAnnounce 挂起后返回 defer 且期间 clearAnnounce：恰好 dropped 一次，不排回队首',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const live = new LiveLedger();
    live.complete('active-defer', '前台正忙时被推迟的结论');

    const deferGate = deferred<'defer'>();
    const attempts: string[] = [];
    const drops = dropRecorder(live);
    const runtime = makeRuntime(clock, {
      speakAnnounce: async (entry) => {
        attempts.push(entry.taskId ?? entry.speech);
        return deferGate.promise;
      },
      onAnnounceDropped: drops.record,
    });

    const entry: AnnounceItem = {
      speech: '前台正忙时被推迟的结论',
      taskId: 'active-defer',
      query: 'defer 测试',
    };

    try {
      runtime.enqueueAnnounce(entry);
      await clock.drain();
      assert.deepEqual(attempts, ['active-defer'], '活动条应已进入 speakAnnounce');
      assert.equal(live.delivered('active-defer'), 'pending');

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
      assert.equal(live.delivered('active-defer'), 'dropped');
      assert.deepEqual(
        attempts,
        ['active-defer'],
        '清空之后旧尝试不得排回队首或重试，最多只保留清空前那一次',
      );
      assert.equal(
        live.settlements.filter((settlement) => settlement.taskId === 'active-defer').length,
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

test(
  '活动条已经 spoken / interrupted 后 clearAnnounce：不改写结局、不补 dropped，排队条各 dropped 一次',
  { timeout: 20_000 },
  async () => {
    for (const outcome of ['spoken', 'interrupted'] as const) {
      const clock = new VirtualClock();
      const live = new LiveLedger();
      const taskId = `active-${outcome}`;
      const speech = outcome === 'spoken' ? '已经全部念完的结论' : '念到一半被打断的结论';
      live.complete(taskId, speech);
      live.complete('queued', '排队条');

      const attempts: string[] = [];
      const drops = dropRecorder(live);
      let releaseGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      const runtime = makeRuntime(clock, {
        speakAnnounce: async (entry) => {
          attempts.push(entry.taskId ?? entry.speech);
          if (entry.taskId === taskId) {
            // 生产里这一步由 LiveOrchestrator 的 playAudio 结算：已经有字节出去，
            // 结局是 spoken / interrupted，而不是 dropped。
            live.settle(entry, outcome);
            await gate;
          }
          return 'spoken';
        },
        onAnnounceDropped: drops.record,
      });

      const active: AnnounceItem = { speech, taskId, query: '已出声对照' };
      const queued: AnnounceItem = { speech: '排队条', taskId: 'queued', query: '排队条' };

      try {
        runtime.enqueueAnnounce(active);
        await clock.drain();
        assert.deepEqual(attempts, [taskId], '活动条应已进入 speakAnnounce');
        assert.equal(
          live.delivered(taskId),
          outcome,
          `活动条已经有一部分/全部声音出去，应先结算 ${outcome}`,
        );

        runtime.enqueueAnnounce(queued);
        await clock.drain();
        assert.equal(live.delivered('queued'), 'pending');
        const settlementsBefore = live.settlements
          .filter((settlement) => settlement.taskId === taskId).length;

        runtime.clearAnnounce();

        assert.deepEqual(
          drops.ids,
          ['queued'],
          '只有尚未开始的排队条按 dropped 结算；已出声的活动条不在其中',
        );
        assert.equal(live.delivered('queued'), 'dropped');
        assert.equal(live.delivered(taskId), outcome);

        releaseGate();
        await clock.drain();
        await advance(clock, 5_000);

        assert.deepEqual(drops.ids, ['queued'], '排队条也只能 dropped 一次');
        assert.equal(
          live.delivered(taskId),
          outcome,
          `clearAnnounce 不能把已经 ${outcome} 的条目改写成 dropped`,
        );
        assert.equal(
          live.settlements.filter((settlement) => settlement.taskId === taskId).length,
          settlementsBefore,
          '已出声的活动条不得重复结算',
        );
        assert.deepEqual(attempts, [taskId], '清空后旧尝试与排队条都不得复活');
        assert.equal(runtime.idle, true);
      } finally {
        releaseGate();
        runtime.dispose();
      }
    }
  },
);

// ---------------------------------------------------------------- clear 后失败

test(
  'clearAnnounce 后活动条 reject：不排回队首、不重试，未开始条目 dropped 一次，失败只报一次',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const attempts: string[] = [];
    const failures: Array<{ readonly speech: string; readonly message: string }> = [];
    const dropped: string[] = [];
    const announces: Array<{ readonly pending: boolean; readonly spoken: boolean }> = [];

    let rejectActive!: (error: Error) => void;
    const activeGate = new Promise<'spoken'>((_resolve, reject) => {
      rejectActive = reject;
    });

    const runtime = makeRuntime(clock, {
      speakAnnounce: async (entry) => {
        attempts.push(entry.speech);
        if (entry.taskId === 'active') {
          return activeGate;
        }
        return 'spoken';
      },
      onAnnounceDropped: (entry) => {
        dropped.push(entry.taskId ?? entry.speech);
      },
      onAnnounceFailed: (entry, error) => {
        failures.push({ speech: entry.speech, message: error.message });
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
      assert.deepEqual(attempts, ['第一条活动'], '安静窗未走完时不能复活');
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
      assert.equal(runtime.idle, true);
    } finally {
      rejectActive(new Error('测试收尾：已结束的活动条'));
      runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- dispose 断连边界

test(
  'dispose 断连挂起在 opening_mic / defer 时不得误报 dropped；先 clear 再 dispose 仍 dropped 一次',
  { timeout: 10_000 },
  async () => {
    // 1. opening_mic 期间直接 dispose（网络断连）：不是用户清空，不能记 dropped。
    {
      const clock = new VirtualClock();
      const live = new LiveLedger();
      live.complete('disconnect-mic', '开麦时断连');
      const micGate = deferred<boolean>();
      const drops = dropRecorder(live);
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
        assert.equal(live.delivered('disconnect-mic'), 'pending');
      } finally {
        micGate.resolve(false);
        runtime.dispose();
      }
    }

    // 2. speakAnnounce 返回 defer 期间直接 dispose：同样不得记 dropped。
    {
      const clock = new VirtualClock();
      const live = new LiveLedger();
      live.complete('disconnect-defer', '推迟时断连');
      const speakGate = deferred<'defer'>();
      const drops = dropRecorder(live);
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
        assert.equal(live.delivered('disconnect-defer'), 'pending');
      } finally {
        speakGate.resolve('defer');
        runtime.dispose();
      }
    }

    // 3. 用户先 clearAnnounce、随后断连 dispose：显式清空仍然生效，恰好 dropped 一次。
    {
      const clock = new VirtualClock();
      const live = new LiveLedger();
      live.complete('clear-then-dispose', '先清后断');
      const micGate = deferred<boolean>();
      const drops = dropRecorder(live);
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
        assert.equal(live.delivered('clear-then-dispose'), 'dropped');
      } finally {
        micGate.resolve(false);
        runtime.dispose();
      }
    }
  },
);
