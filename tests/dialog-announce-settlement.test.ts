/**
 * 后台播报的**失败与结算**契约。
 *
 * 这里守两件事，都是「队列已经取出条目之后」才会暴露的静默错误：
 *
 * 1. `speakAnnounce` 抛错
 *    - 条目不能因为已经 `shift()` 过就消失；
 *    - rejection 不能从 `void this.flushAnnounce()` 漏成 `unhandledRejection`；
 *    - 明确语义：记一次失败，排回**队首**，按播报空窗退避后再试；只有
 *      真正 `spoken` 之后才继续下一条。失败当下不能原地紧密重试。
 *
 * 2. `clearAnnounce`（双击 / 明确「别念了」）
 *    - 每个**尚未开始**且带 `taskId` 的条目恰好结算一次 `dropped`；
 *    - 正在 `speakAnnounce` 里的活动条目由它自己的结局结算（这里用
 *      `interrupted`），不能被 clear 再按 `dropped` 结算第二次；
 *    - 清队列后，`live-session-store` 投影给 Omni 的快照不能还写着
 *      「尚未播报给哥」。
 *
 * 时间全走 {@link VirtualClock}；`DialogRuntime` 是生产那一份。Live 快照直接走
 * `reduceLiveSession` / `projectOmniSnapshot`，不另写一份投影。
 *
 * 说明：当前 `DialogOptions` 还没有「逐条 dropped」的出口。本测试按契约把它
 * 记作 `onAnnounceDropped`（通用结算口 `onAnnounceSettled(item, 'dropped')`
 * 同样接受）；`onAnnounceFailed` / `onAnnounceError` 是失败可观测的契约口
 * （实现用日志记录失败也接受）。这些字段在测试里以扩展类型传给构造函数，
 * 实现补上之后不需要改测试。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceItem, DialogOptions } from '../src/app/dialog.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentProvider, BackgroundTaskReport, TtsProvider } from '../src/providers.ts';
import type { DownlinkSink } from '../src/transport.ts';

/** 播报安静窗；与 `src/app/dialog.ts` 的 `ANNOUNCE_QUIET_MS` 相同。 */
const QUIET_MS = 800;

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

/**
 * 尚未进入 `DialogOptions` 的新契约口。
 *
 * - `onAnnounceDropped`：条目从未开始就被 clear 掉时，逐条通知会话层；
 * - `onAnnounceFailed` / `onAnnounceError`：`speakAnnounce` 抛错时至少有一个
 *   可观测出口（日志也接受；测试里两个名字都接，避免绑定具体拼写）。
 */
interface SettlementDialogOptions extends DialogOptions {
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
}

interface RuntimeHooks {
  readonly speakAnnounce?: DialogOptions['speakAnnounce'];
  readonly cancelAnnounce?: () => void;
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
  readonly log?: (line: string) => void;
}

/** 真实 `DialogRuntime`，只替换本测试关心的几个口。 */
function makeRuntime(clock: VirtualClock, hooks: RuntimeHooks = {}): DialogRuntime {
  const options: SettlementDialogOptions = {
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
    ...(hooks.speakAnnounce === undefined ? {} : { speakAnnounce: hooks.speakAnnounce }),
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
      call: () => true,
      assemble: () => {},
      end: () => {},
    },
    log: hooks.log ?? (() => {}),
  };
  // 扩展字段在运行时已经挂上；构造函数按 DialogOptions 读取已知部分。
  return new DialogRuntime(options);
}

/** 让时间真的走过一个空窗；`runUntil` 会先排空微任务，再触发到点的定时器。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

/**
 * Live 投递账。只调用 `live-session-store` 的公开纯函数：
 * `task.completed` 造出 pending 条目，`announce.settled` 写结局，快照由
 * `projectOmniSnapshot` 投影。
 */
class LiveLedger {
  private current: LiveSessionState = initialLiveSessionState();
  readonly settlements: Array<{ readonly taskId: string; readonly outcome: string }> = [];

  get state(): LiveSessionState {
    return this.current;
  }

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

  delivered(taskId: string): string | undefined {
    return this.current.tasks[taskId]?.delivered;
  }

  /**
   * `announce.settled` 的类型目前只有 spoken / interrupted；`dropped` 是
   * live-session-store 已经支持的投递态，但事件联合还没列出来。这里按契约
   * 发出去，测试只经过 `reduceLiveSession` 的现有分支。
   */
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
}

/** 快照里某一行的全文（按 `任务 <id> |` 精确定位，别让 id 前缀串行）。 */
function lineOf(snapshot: string, taskId: string): string {
  return snapshot
    .split('\n')
    .find((line) => line.includes(`任务 ${taskId} |`)) ?? '';
}

// ---------------------------------------------------------------- speakAnnounce 失败

test(
  'speakAnnounce 抛错：不吞条目、不产生 unhandledRejection，退避重试成功后才继续下一条',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const attempts: string[] = [];
    const failures: string[] = [];
    const logs: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const runtime = makeRuntime(clock, {
      log: (line) => { logs.push(line); },
      onAnnounceFailed: (item, error) => {
        failures.push(`${item.speech}:${error.message}`);
      },
      onAnnounceError: (item, error) => {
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
      assert.ok(
        failures.length > 0
          || logs.some((line) => /失败|异常|error/i.test(line)),
        `播报失败必须可观测（失败回调或日志），实际 failures=${JSON.stringify(failures)}, logs=${JSON.stringify(logs)}`,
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
      assert.equal(runtime.idle, true, '全部播完后队列应收干净');
      assert.deepEqual(unhandled, [], '重试成功之后也不该冒出迟到的 unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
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
    assert.deepEqual(attempts, ['第一条 defer'], `不足 ${QUIET_MS} ms 不应重试`);

    await advance(clock, 5_000);
    assert.deepEqual(
      attempts,
      ['第一条 defer', '第一条 defer', '第二条正常'],
      '空窗后先重试被推迟的那条，再念后到的',
    );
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
  } finally {
    runtime.dispose();
  }
});

// ---------------------------------------------------------------- clearAnnounce 结算

test(
  'clearAnnounce：未开始的 taskId 条目逐条结算 dropped，活动条目不重复结算，Live 快照不再称未播',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const live = new LiveLedger();
    live.complete('active', '正在念的结论');
    live.complete('q1', '排队结论一');
    live.complete('q2', '排队结论二');

    const dropped: string[] = [];
    const droppedCalls: string[] = [];
    const attempts: string[] = [];
    let release: () => void = () => {};
    const activeGate = new Promise<void>((resolve) => { release = resolve; });

    const recordDropped = (item: AnnounceItem): void => {
      droppedCalls.push(item.speech);
      if (item.taskId === undefined) return;
      dropped.push(item.taskId);
      live.settle(item, 'dropped');
    };

    const runtime = makeRuntime(clock, {
      onAnnounceDropped: recordDropped,
      // 另一条同样语义的契约口：结算事件已经叫 `announce.settled`，实现若用
      // 通用结算回调而不是专用 dropped 回调，这里也接住。
      onAnnounceSettled: (item, outcome) => {
        if (outcome === 'dropped') recordDropped(item);
      },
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
        [...dropped].sort(),
        ['q1', 'q2'],
        '每个尚未开始且带 taskId 的条目必须恰好 dropped 一次；无 taskId 的条目不结算',
      );
      assert.equal(
        droppedCalls.length,
        2,
        `只应结算排队中的两条，实际逐条回调 ${JSON.stringify(droppedCalls)}`,
      );
      assert.equal(
        droppedCalls.includes('正在念的结论'),
        false,
        '活动条目不能因为 clear 被当成「尚未开始」再结算一次',
      );
      assert.equal(
        droppedCalls.includes('没有任务号的排队项'),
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

      release();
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
      release();
      runtime.dispose();
    }
  },
);