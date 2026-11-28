/**
 * `BackgroundTaskBus` 异步移交等待集合的生命周期。
 *
 * 现行实现只有 `maxQueue`，没有等待上限：`asyncPending` 里的任务如果永远等不到
 * dsh 回调，就会一直保持 `running`。本文件把最小契约钉在行为上（当前实现因此是
 * 有效 RED）：
 *
 * - 总线接受可注入的 `clock` 与显式 `asyncTimeoutMs`，等待上限只走这个时钟；
 * - 到期后任务离开 `running` / `asyncPending`，且只结算一次；
 * - 之后的时钟推进和迟到的 dsh 回调都不能把终态复活或再结算一次；
 * - `maxQueue` 只限制还没被工人取走的队列，不能替代 `asyncPending` 的清理；
 * - 不要求常驻轮询、常驻监控或自动重试。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cancel, Clock } from '../src/app/clock.ts';
import {
  BackgroundTaskBus,
  type BackgroundTaskBusOptions,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import type { BackgroundTaskReport } from '../src/providers.ts';

/** 测试里显式给出的等待上限，不用生产默认值，也不依赖墙钟。 */
const ASYNC_TIMEOUT_MS = 30_000;

interface ManualTimer {
  at: number;
  seq: number;
  readonly fn: () => void;
  readonly period: number | null;
  cancelled: boolean;
}

/**
 * 只由测试推进的时钟。
 *
 * `after` / `every` 都记录在这里，测试可以断言总线真的把等待上限挂到注入时钟上，
 * 而不是偷偷用 `setTimeout` 或轮询。
 */
class ManualClock implements Clock {
  private t = 0;
  private seq = 0;
  private readonly timers: ManualTimer[] = [];
  readonly afterDelays: number[] = [];

  now(): number {
    return this.t;
  }

  localHour(): number {
    return 12;
  }

  after(ms: number, fn: () => void): Cancel {
    return this.schedule(ms, fn, null);
  }

  every(ms: number, fn: () => void): Cancel {
    return this.schedule(ms, fn, ms);
  }

  get pending(): number {
    return this.timers.reduce((n, timer) => n + (timer.cancelled ? 0 : 1), 0);
  }

  advance(ms: number): void {
    assert.ok(Number.isFinite(ms) && ms >= 0, `虚拟时钟不能倒退：${ms}`);
    const target = this.t + ms;
    for (let guard = 0; guard < 10_000; guard += 1) {
      let next: ManualTimer | undefined;
      for (const timer of this.timers) {
        if (timer.cancelled || timer.at > target) continue;
        if (
          next === undefined
          || timer.at < next.at
          || (timer.at === next.at && timer.seq < next.seq)
        ) {
          next = timer;
        }
      }
      if (next === undefined) break;
      this.t = Math.max(this.t, next.at);
      if (next.period === null) {
        next.cancelled = true;
      } else {
        next.at += next.period;
        next.seq = this.seq;
        this.seq += 1;
      }
      next.fn();
    }
    if (this.t < target) this.t = target;
  }

  private schedule(ms: number, fn: () => void, period: number | null): Cancel {
    assert.ok(Number.isFinite(ms) && ms >= 0, `非法的时钟延迟：${ms}`);
    const timer: ManualTimer = {
      at: this.t + ms,
      seq: this.seq,
      fn,
      period,
      cancelled: false,
    };
    this.seq += 1;
    this.timers.push(timer);
    if (period === null) this.afterDelays.push(ms);
    return () => {
      timer.cancelled = true;
    };
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function settle(): Promise<void> {
  await flush();
  await flush();
}

function must<T>(value: T | undefined, what: string): T {
  assert.ok(value, what);
  return value;
}

interface AsyncResult {
  readonly text: string;
  readonly speech?: string;
  readonly emotion?: string;
  readonly asyncDispatched?: boolean;
  readonly asyncTargetId?: string;
}

interface Slot {
  readonly resolve: (value: AsyncResult) => void;
  readonly reject: (err: unknown) => void;
}

function holdRunner(): {
  readonly runner: BackgroundTaskRunner;
  readonly calls: Array<{ readonly taskId: string; readonly query: string }>;
  readonly pending: Slot[];
} {
  const calls: Array<{ readonly taskId: string; readonly query: string }> = [];
  const pending: Slot[] = [];
  const runner: BackgroundTaskRunner = {
    execute(req) {
      calls.push({ taskId: req.taskId, query: req.query });
      return new Promise<AsyncResult>((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
  };
  return { runner, calls, pending };
}

interface BusWithAsyncClock extends Omit<BackgroundTaskBusOptions, 'clock' | 'asyncTimeoutMs'> {
  readonly clock: Clock;
  readonly asyncTimeoutMs: number;
}

/**
 * 现行 `BackgroundTaskBusOptions` 还没有这两个字段；用一次显式转换让测试先定义
 * 最小契约。实现落地后可以把这里收窄成真实类型，测试行为不用改。
 */
function makeBus(options: BusWithAsyncClock): BackgroundTaskBus {
  const { clock, asyncTimeoutMs, now, ...rest } = options;
  return new BackgroundTaskBus({
    ...rest,
    // 日志时间也走同一个手工时钟，避免任何墙钟进入被测路径。
    now: now ?? (() => clock.now()),
    clock,
    asyncTimeoutMs,
  } as unknown as BackgroundTaskBusOptions);
}

/** `asyncPending` 是要求的等待集合；兼容未来用 Set 实现。 */
function pendingAsyncCount(bus: BackgroundTaskBus): number {
  const store = (bus as unknown as {
    readonly asyncPending: { readonly size?: number; readonly length?: number };
  }).asyncPending;
  return store.size ?? store.length ?? 0;
}

function terminalEventsFor(
  events: readonly BackgroundTaskLifecycleEvent[],
  taskId: string,
): BackgroundTaskLifecycleEvent[] {
  return events.filter((event) =>
    event.taskId === taskId
    && (event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled'));
}

test('asyncPending 的等待上限由注入时钟驱动：到期离开等待集合，只结算一次', async () => {
  const clock = new ManualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus({
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    clock,
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const task = bus.dispatch({ query: '查一下慢任务', source: 'tool_call', turnNo: 1 });
  await settle();
  must(held.pending[0], '第一次 execute').resolve({
    text: '',
    asyncDispatched: true,
    asyncTargetId: 'sub-slow',
  });
  await settle();

  assert.equal(task.state(), 'running');
  assert.equal(bus.activeCount(), 1);
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(held.calls.length, 1);

  clock.advance(ASYNC_TIMEOUT_MS - 1);
  await settle();
  assert.equal(task.state(), 'running', '未到上限不得提前结算');
  assert.equal(bus.activeCount(), 1);
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(terminalEventsFor(events, task.taskId).length, 0);

  clock.advance(1);
  await settle();

  assert.notEqual(task.state(), 'running', '到期后必须离开 running');
  const terminal = terminalEventsFor(events, task.taskId);
  assert.equal(terminal.length, 1, '超时只能结算一次');
  assert.notEqual(terminal[0]?.type, 'completed', '没有结果的等待不能记成 completed');
  assert.ok(
    task.state() === 'failed' || task.state() === 'cancelled',
    `超时终态必须是 failed/cancelled，实际 ${task.state()}`,
  );
  assert.deepEqual(
    clock.afterDelays,
    [ASYNC_TIMEOUT_MS],
    '等待上限必须挂在注入时钟上，并且使用显式 asyncTimeoutMs',
  );
  assert.equal(bus.activeCount(), 0);
  assert.equal(bus.hasActiveReportable(), false);
  assert.equal(pendingAsyncCount(bus), 0, '超时必须离开 asyncPending 等待集合');
  assert.equal(clock.pending, 0, '触发过的一次性等待上限不能继续挂着');
  assert.equal(held.calls.length, 1, '超时不得自动重试');

  const settledState = task.state();
  const reportsBeforeLate = reports.filter((report) => report.taskId === task.taskId).length;
  assert.ok(reportsBeforeLate <= 1, '一次结算最多产生一条该任务的汇报');

  // 多推几次时钟不能产生第二次结算。
  clock.advance(ASYNC_TIMEOUT_MS * 2);
  await settle();
  assert.equal(task.state(), settledState);
  assert.equal(terminalEventsFor(events, task.taskId).length, 1);

  // 迟到的 dsh 回调不能复活终态，也不能再结算这条任务。
  bus.ingestExternalAnnouncement('迟到的慢任务结果', undefined, '查一下慢任务', 'sub-slow');
  await settle();
  assert.equal(task.state(), settledState, '迟到回调不得复活终态');
  assert.equal(pendingAsyncCount(bus), 0, '迟到回调不得重新挂回等待集合');
  assert.equal(terminalEventsFor(events, task.taskId).length, 1, '迟到回调不得二次结算');
  assert.equal(
    reports.filter((report) => report.taskId === task.taskId).length,
    reportsBeforeLate,
    '迟到回调不得重复汇报同一条任务',
  );
  assert.equal(held.calls.length, 1, '迟到回调不得触发重跑');
});

test('正常异步回调会取消等待上限，之后推进时钟不再造出第二次结算', async () => {
  const clock = new ManualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus({
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    clock,
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const task = bus.dispatch({ query: '查一下正常任务', source: 'tool_call', turnNo: 2 });
  await settle();
  must(held.pending[0], 'execute').resolve({
    text: '',
    asyncDispatched: true,
    asyncTargetId: 'sub-ok',
  });
  await settle();
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(clock.pending, 1, '移交后应先挂上等待上限');

  bus.ingestExternalAnnouncement('正常任务的结果', undefined, '查一下正常任务', 'sub-ok');
  await settle();

  assert.equal(task.state(), 'completed');
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(clock.pending, 0, '正常结算必须取消等待上限');
  assert.equal(terminalEventsFor(events, task.taskId).length, 1);
  assert.equal(reports.filter((report) => report.taskId === task.taskId).length, 1);

  // 如果结算后还留着定时器，这里会补一条迟到的失败/取消。
  clock.advance(ASYNC_TIMEOUT_MS * 3);
  await settle();
  assert.equal(task.state(), 'completed');
  assert.equal(terminalEventsFor(events, task.taskId).length, 1);
  assert.equal(reports.filter((report) => report.taskId === task.taskId).length, 1);
  assert.equal(held.calls.length, 1);
});

test('maxQueue 只限制排队，不能替代 asyncPending 的超时清理', async () => {
  const clock = new ManualClock();
  const held = holdRunner();
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus({
    runner: held.runner,
    onReport: () => {},
    onLifecycle: (event) => { events.push(event); },
    clock,
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
    maxQueue: 1,
  });

  const waitingForCallback = bus.dispatch({
    query: '最早移交的慢任务',
    source: 'tool_call',
    turnNo: 3,
  });
  await settle();
  must(held.pending[0], 'async execute').resolve({
    text: '',
    asyncDispatched: true,
    asyncTargetId: 'sub-queue',
  });
  await settle();
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(bus.activeCount(), 1);

  // 占住工人，再塞满 maxQueue=1 的待取队列。
  const running = bus.dispatch({ query: '占用工人', source: 'early_rule', turnNo: 4 });
  await settle();
  const queued = bus.dispatch({ query: '排队一', source: 'early_rule', turnNo: 5 });
  const overflow = bus.dispatch({ query: '排队二', source: 'early_rule', turnNo: 6 });

  assert.equal(running.state(), 'running');
  assert.equal(queued.state(), 'queued');
  assert.equal(overflow.state(), 'cancelled', '普通队列上限照旧丢弃新排队任务');
  assert.equal(waitingForCallback.state(), 'running');
  assert.equal(pendingAsyncCount(bus), 1, '队列满不能把 asyncPending 顶掉');

  clock.advance(ASYNC_TIMEOUT_MS);
  await settle();

  assert.notEqual(waitingForCallback.state(), 'running', '超时必须清掉 asyncPending，而不是靠 maxQueue');
  assert.equal(clock.pending, 0, 'asyncPending 的超时定时器应随清理结束');
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(terminalEventsFor(events, waitingForCallback.taskId).length, 1);
  assert.equal(running.state(), 'running', '队列上限/异步超时都不得误伤正在跑的任务');
  assert.equal(queued.state(), 'queued', '排队中的任务不受 asyncPending 超时影响');
  assert.equal(overflow.state(), 'cancelled');

  // 等所有持槽的 Promise 收尾，避免测试进程里留下悬空工作。
  must(held.pending[1], 'running execute').resolve({ text: '跑完了' });
  await settle();
  must(held.pending[2], 'queued execute').resolve({ text: '也跑完了' });
  await settle();
});