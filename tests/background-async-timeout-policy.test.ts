/**
 * `BackgroundTaskBus` 异步等待的**策略与生命周期**：
 *
 * - 默认不设硬上限，0 明确关闭；不给上限就不许自己编一个旧默认值；
 * - 显式正值只由注入时钟驱动，到期离开等待集合且只结算一次；
 * - 正常回调会取消等待上限，之后的时钟推进或迟到回调都不能二次结算；
 * - 各 attempt 独立收 unknown，迟到回调只按严格执行身份结算；
 * - `maxQueue` 只限制还没被工人取走的队列，不能替代异步等待的清理。
 *
 * 时间只走 `VirtualClock`；总线是生产那一份，不重写实现、不 mock `clock.after`。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BackgroundTaskBus,
  type BackgroundTaskBusOptions,
  type BackgroundTaskHandle,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRequest,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type { BackgroundTaskReport } from '../src/providers.ts';

/** 对照用：显式给出的上限，不能落到生产默认值。 */
const ASYNC_TIMEOUT_MS = 30_000;
/** 旧实现写死的 10 分钟，只用来证明默认值不再是它。 */
const LEGACY_DEFAULT_MS = 10 * 60_000;
/** 比一次长构建更长的虚拟时间；推进它不应产生任何回调或计时器。 */
const LONG_BUILD_MS = 24 * 60 * 60_000;
const FAILURE_SUMMARY = '刚才那个任务没跑成，稍后可以再让我试一次。';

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

function must<T>(value: T | undefined, what: string): T {
  assert.ok(value, what);
  return value;
}

/** 一次宏任务边界足够让 `runTask` 的 Promise 续体和 `drain()` 推进。 */
function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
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

function makeBus(
  clock: VirtualClock,
  options: Omit<BackgroundTaskBusOptions, 'clock' | 'now' | 'ledger'>,
): BackgroundTaskBus {
  const now = () => clock.now();
  return new BackgroundTaskBus({
    ...options,
    ledger: new InMemoryBackgroundTaskLedgerV2({ now }),
    clock,
    now,
  });
}

/** 推进虚拟时间；`runUntil` 自带微任务排空，不睡墙钟。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  assert.ok(Number.isFinite(ms) && ms >= 0, `虚拟时钟不能倒退：${ms}`);
  await clock.runUntil(clock.now() + ms);
}

/** 派一条任务，等工人执行，再把它异步移交给指定目标。 */
async function dispatchAsync(
  bus: BackgroundTaskBus,
  held: ReturnType<typeof holdRunner>,
  req: BackgroundTaskRequest,
  targetId: string,
): Promise<BackgroundTaskHandle> {
  const handle = bus.dispatch(req);
  await flush();
  must(held.pending.at(-1), `${handle.taskId} 的 execute`).resolve({
    text: '',
    asyncDispatched: true,
    asyncTargetId: targetId,
  });
  await flush();
  return handle;
}

/** 已移交、等待 dsh 回调的任务数。R3 S23.4 删除了 `asyncPending` 集合，等待集合改为从单一登记表按 handed_off 相位派生（Main 裁定 2026-11-30，断言不变）。 */
function pendingAsyncCount(bus: BackgroundTaskBus): number {
  return (bus as unknown as { handedOffCount(): number }).handedOffCount();
}

function terminalEventsFor(
  events: readonly BackgroundTaskLifecycleEvent[],
  taskId: string,
): BackgroundTaskLifecycleEvent[] {
  return events.filter((event) =>
    event.taskId === taskId
    && (event.type === 'completed'
      || event.type === 'failed'
      || event.type === 'cancelled'
      || event.type === 'unknown'));
}

function failureReports(reports: readonly BackgroundTaskReport[]): BackgroundTaskReport[] {
  return reports.filter((report) => report.summary === FAILURE_SUMMARY);
}

/**
 * 默认/0 的共同断言：移交后没有计时器，推进很久仍 running，且不产生任何
 * 汇报或终态事件。把「计时器」和「状态」放在同一个 deepEqual 里，失败时能
 * 一次看到默认值落到了哪个旧上限。
 */
async function assertNoHardTimeout(
  bus: BackgroundTaskBus,
  clock: VirtualClock,
  held: ReturnType<typeof holdRunner>,
  task: BackgroundTaskHandle,
  events: readonly BackgroundTaskLifecycleEvent[],
  reports: readonly BackgroundTaskReport[],
): Promise<void> {
  assert.equal(task.state(), 'running');
  assert.equal(pendingAsyncCount(bus), 1);

  const timerAtHandoff = clock.pending;
  const nextDueAtHandoff = clock.nextDue(clock.now() + LONG_BUILD_MS);

  await advance(clock, LONG_BUILD_MS);

  assert.deepEqual(
    {
      timerAtHandoff,
      nextDueAtHandoff,
      state: task.state(),
      timerAfter: clock.pending,
      pendingAsync: pendingAsyncCount(bus),
      active: bus.activeCount(),
      reports: reports.length,
      terminals: terminalEventsFor(events, task.taskId).length,
    },
    {
      timerAtHandoff: 0,
      nextDueAtHandoff: null,
      state: 'running',
      timerAfter: 0,
      pendingAsync: 1,
      active: 1,
      reports: 0,
      terminals: 0,
    },
  );
  assert.equal(held.calls.length, 1, '等待不是重跑，执行器只应被调用一次');
}

test('asyncTimeoutMs=0 明确表示不挂硬超时：长推进仍 running 且没有计时器', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: 0,
  });

  const task = await dispatchAsync(
    bus,
    held,
    { query: '跑一次长构建', source: 'tool_call', turnNo: 1 },
    'sub-long-build-zero',
  );
  await assertNoHardTimeout(bus, clock, held, task, events, reports);
});

test('默认配置不把长任务压成 10 分钟：无显式正值上限就不挂计时器', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  // 故意不传 asyncTimeoutMs：这是生产装配的默认形态。
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
  });

  const task = await dispatchAsync(
    bus,
    held,
    { query: '跑一次长构建', source: 'tool_call', turnNo: 2 },
    'sub-long-build-default',
  );
  await assertNoHardTimeout(bus, clock, held, task, events, reports);

  // `assertNoHardTimeout` 推进了 24 小时，已经远超过旧默认的 10 分钟；
  // 这里显式写出旧值，避免以后有人把 LONG_BUILD_MS 缩短到 10 分钟以内。
  assert.ok(LEGACY_DEFAULT_MS < LONG_BUILD_MS);
  assert.equal(task.state(), 'running');
  assert.equal(clock.pending, 0);
});

test('显式上限由 VirtualClock 驱动，到期记 unknown，严格匹配的迟到结果只播报一次', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const task = await dispatchAsync(
    bus,
    held,
    { query: '显式等三十秒', source: 'tool_call', turnNo: 3 },
    'sub-explicit-timeout',
  );

  assert.equal(task.state(), 'running');
  assert.equal(bus.activeCount(), 1);
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(held.calls.length, 1);

  // 只挂一个一次性计时器，且到期正好是显式上限：没有更早的轮询、
  // 也没有悄悄退回旧默认值。
  assert.equal(clock.pending, 1, '显式正值必须挂一个等待上限');
  assert.equal(clock.nextDue(clock.now() + ASYNC_TIMEOUT_MS - 1), null, '不能挂更早的计时器');
  assert.equal(clock.nextDue(clock.now() + ASYNC_TIMEOUT_MS), ASYNC_TIMEOUT_MS);

  await advance(clock, ASYNC_TIMEOUT_MS - 1);
  assert.equal(task.state(), 'running', '未到上限不得提前结算');
  assert.equal(bus.activeCount(), 1);
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(terminalEventsFor(events, task.taskId).length, 0);
  assert.equal(reports.length, 0);
  assert.equal(clock.pending, 1);

  await advance(clock, 1);
  assert.equal(task.state(), 'unknown', '等待 dsh 回调超时按 unknown 结算');
  assert.equal(pendingAsyncCount(bus), 0, '到期必须离开等待集合');
  assert.equal(clock.pending, 0, '到期后计时器不能继续挂着');
  assert.equal(bus.activeCount(), 0);
  assert.equal(bus.hasActiveReportable(), false, '超时后不得残留可播报任务');
  assert.deepEqual(terminalEventsFor(events, task.taskId).map((event) => event.type), ['unknown']);
  assert.equal(failureReports(reports).length, 0, 'unknown 不得发失败报告');
  assert.equal(reports.length, 0, '结果未知时不播报');
  assert.equal(held.calls.length, 1, '超时不得自动重试');

  // 多推几次时钟不能产生第二次结算。
  await advance(clock, ASYNC_TIMEOUT_MS * 2);
  assert.equal(task.state(), 'unknown');
  assert.deepEqual(terminalEventsFor(events, task.taskId).map((event) => event.type), ['unknown']);

  const exactCallback = {
    taskId: task.taskId,
    attemptId: task.attemptId,
    targetId: 'sub-explicit-timeout',
    sourceKind: 'tool-jobs',
    isProgress: false,
  } as const;
  bus.ingestExternalAnnouncement(
    '迟到的结果', undefined, '显式等三十秒', 'sub-explicit-timeout', exactCallback,
  );
  await flush();
  assert.equal(task.state(), 'completed', '严格身份匹配的迟到结果应从 unknown 完成');
  assert.deepEqual(terminalEventsFor(events, task.taskId).map((event) => event.type),
    ['unknown', 'completed']);
  assert.equal(failureReports(reports).length, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, '迟到的结果');
  bus.ingestExternalAnnouncement(
    '重复的迟到结果', undefined, '显式等三十秒', 'sub-explicit-timeout', exactCallback,
  );
  await flush();
  assert.equal(reports.length, 1, '重复回调不得二次播报');
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(held.calls.length, 1, '迟到回调不得重跑');
});

test('正常异步回调会取消显式上限，之后推进时钟不再产生第二次结算', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const task = await dispatchAsync(
    bus,
    held,
    { query: '正常回调的任务', source: 'tool_call', turnNo: 4 },
    'sub-explicit-ok',
  );
  assert.equal(pendingAsyncCount(bus), 1, '回调前必须仍在等待集合');
  assert.equal(clock.pending, 1, '移交后应先挂上显式上限');

  bus.ingestExternalAnnouncement('正常结果', undefined, '正常回调的任务', 'sub-explicit-ok');
  await flush();

  assert.equal(task.state(), 'completed');
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(clock.pending, 0, '正常结算必须取消等待上限');
  assert.equal(terminalEventsFor(events, task.taskId).length, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, '正常结果');

  await advance(clock, ASYNC_TIMEOUT_MS * 3);
  assert.equal(task.state(), 'completed');
  assert.equal(terminalEventsFor(events, task.taskId).length, 1);
  assert.equal(reports.length, 1);
  assert.equal(held.calls.length, 1);
});

test('maxQueue 只限制排队，不能替代异步等待的上限清理', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: () => {},
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
    maxQueue: 1,
  });

  const waitingForCallback = await dispatchAsync(
    bus,
    held,
    { query: '最早移交的慢任务', source: 'tool_call', turnNo: 5 },
    'sub-queue',
  );
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(bus.activeCount(), 1);

  // 占住工人，再塞满 maxQueue=1 的待取队列。
  const running = bus.dispatch({ query: '占用工人', source: 'early_rule', turnNo: 6 });
  await flush();
  const queued = bus.dispatch({ query: '排队一', source: 'early_rule', turnNo: 7 });
  const overflow = bus.dispatch({ query: '排队二', source: 'early_rule', turnNo: 8 });

  assert.equal(running.state(), 'running');
  assert.equal(queued.state(), 'queued');
  assert.equal(overflow.state(), 'cancelled', '普通队列上限照旧丢弃新排队任务');
  assert.equal(waitingForCallback.state(), 'running');
  assert.equal(pendingAsyncCount(bus), 1, '队列满不能把异步等待顶掉');

  await advance(clock, ASYNC_TIMEOUT_MS);

  assert.notEqual(waitingForCallback.state(), 'running', '超时必须清掉异步等待，而不是靠 maxQueue');
  assert.equal(clock.pending, 0, '异步等待的计时器应随清理结束');
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(terminalEventsFor(events, waitingForCallback.taskId).length, 1);
  assert.equal(running.state(), 'running', '队列上限/异步超时都不得误伤正在跑的任务');
  assert.equal(queued.state(), 'queued', '排队中的任务不受异步超时影响');
  assert.equal(overflow.state(), 'cancelled');

  // 收尾所有持槽 Promise，避免测试进程里留下悬空工作。
  must(held.pending[1], 'running execute').resolve({ text: '跑完了' });
  await flush();
  await flush();
  must(held.pending[2], 'queued execute').resolve({ text: '也跑完了' });
  await flush();
});

/** 两条或三条同目标任务错开移交，推进到全部超过各自的显式上限。 */
async function assertSharedTargetExpiry(count: 2 | 3): Promise<void> {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const targetId = `sub-shared-${count}`;
  const handles: BackgroundTaskHandle[] = [];
  for (let i = 0; i < count; i += 1) {
    if (i > 0) await advance(clock, 5_000);
    handles.push(await dispatchAsync(
      bus,
      held,
      {
        query: `第${i + 1}卷`,
        source: 'tool_call',
        turnNo: 10 + i,
      },
      targetId,
    ));
  }

  for (const handle of handles) {
    assert.equal(handle.state(), 'running', '移交后同目标任务都应在等回调');
  }
  assert.equal(bus.activeCount(), count);

  // 最后一条从移交到现在的等待已经超过显式上限；更早的都更久。
  await advance(clock, ASYNC_TIMEOUT_MS);

  for (const handle of handles) {
    assert.equal(handle.state(), 'unknown', '全部到期后同目标任务都应进入 unknown');
    assert.ok(handle.attemptId);
  }
  assert.equal(
    failureReports(reports).length,
    0,
    'unknown 不能产生失败播报',
  );
  assert.equal(reports.length, 0);
  assert.equal(pendingAsyncCount(bus), 0, '超时后不能残留挂起任务');
  assert.equal(clock.pending, 0, '超时后不能残留计时器');
  assert.equal(bus.activeCount(), 0);
  assert.equal(bus.hasActiveReportable(), false);

  for (const [index, handle] of handles.entries()) {
    bus.ingestExternalAnnouncement('迟到的合并总结', undefined, `第${index + 1}卷`, targetId, {
      taskId: handle.taskId,
      attemptId: handle.attemptId,
      targetId,
      sourceKind: 'tool-jobs',
      isProgress: false,
    });
    await flush();
    assert.equal(handle.state(), 'completed', '严格匹配的迟到回调应结算对应 unknown');
  }
  assert.equal(reports.length, count, '每个严格匹配的迟到结果只播报一次');
  assert.equal(failureReports(reports).length, 0);
  assert.equal(handles.filter((handle) => handle.state() === 'completed').length, count);
  assert.equal(pendingAsyncCount(bus), 0);
}

test('两条同 asyncTargetId 的 attempt 独立进入 unknown，严格迟到回调分别结算', async () => {
  await assertSharedTargetExpiry(2);
});

test('三条同 asyncTargetId 的 attempt 独立进入 unknown，严格迟到回调分别结算', async () => {
  await assertSharedTargetExpiry(3);
});

test('同一目标的等待期限独立：一条 unknown 不改变同伴状态', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const targetId = 'sub-staggered';
  const first = await dispatchAsync(
    bus,
    held,
    { query: '卷一', source: 'tool_call', turnNo: 20 },
    targetId,
  );
  // 第一条先走半个上限，第二条再挂到同一个目标上：两条的期限错开。
  await advance(clock, ASYNC_TIMEOUT_MS / 2);
  const second = await dispatchAsync(
    bus,
    held,
    { query: '卷二', source: 'tool_call', turnNo: 21 },
    targetId,
  );
  assert.equal(first.state(), 'running');
  assert.equal(second.state(), 'running');

  // 到第一条自己的期限时，第二条仍在等待。
  await advance(clock, ASYNC_TIMEOUT_MS / 2);
  assert.equal(first.state(), 'unknown');
  assert.equal(second.state(), 'running', '一条 attempt 超时不得改变同伴');
  assert.equal(failureReports(reports).length, 0, 'unknown 不产生失败报告');

  await advance(clock, ASYNC_TIMEOUT_MS / 2);
  assert.equal(second.state(), 'unknown');
  assert.equal(first.state(), 'unknown');
  assert.equal(failureReports(reports).length, 0);
  assert.equal(reports.length, 0);
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(clock.pending, 0);
  assert.equal(bus.activeCount(), 0);

  bus.ingestExternalAnnouncement('第二条迟到结果', undefined, '卷二', targetId, {
    taskId: second.taskId,
    attemptId: second.attemptId,
    targetId,
    sourceKind: 'tool-jobs',
    isProgress: false,
  });
  await flush();
  assert.equal(first.state(), 'unknown');
  assert.equal(second.state(), 'completed');
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, '第二条迟到结果');
});

test('不同 asyncTargetId 独立等待：一个 unknown 不连坐另一个，迟到结果可严格结算', async () => {
  const clock = new VirtualClock();
  const held = holdRunner();
  const reports: BackgroundTaskReport[] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const bus = makeBus(clock, {
    runner: held.runner,
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { events.push(event); },
    asyncTimeoutMs: ASYNC_TIMEOUT_MS,
  });

  const a = await dispatchAsync(
    bus,
    held,
    { query: '目标 A 的问题', source: 'tool_call', turnNo: 30 },
    'sub-A',
  );
  await advance(clock, 10_000);
  const b = await dispatchAsync(
    bus,
    held,
    { query: '目标 B 的问题', source: 'tool_call', turnNo: 31 },
    'sub-B',
  );

  // A 的上限在 30 s，B 在 40 s；现在只到 A 的期限。
  await advance(clock, 20_000);
  assert.equal(a.state(), 'unknown');
  assert.equal(b.state(), 'running', 'A 超时不得把 B 一起结算');
  assert.equal(failureReports(reports).length, 0);
  assert.equal(reports.length, 0, '结果未知时不播报');
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(clock.pending, 1, 'B 的等待上限仍应挂着');

  bus.ingestExternalAnnouncement('B 的正常结果', undefined, '目标 B 的问题', 'sub-B');
  await flush();
  assert.equal(b.state(), 'completed', 'A 的目标墓碑不得挡住 B 的正常回调');
  assert.equal(a.state(), 'unknown');
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, 'B 的正常结果');
  assert.equal(clock.pending, 0);

  bus.ingestExternalAnnouncement('A 的迟到结果', undefined, '目标 A 的问题', 'sub-A', {
    taskId: a.taskId,
    attemptId: a.attemptId,
    targetId: 'sub-A',
    sourceKind: 'tool-jobs',
    isProgress: false,
  });
  await flush();
  assert.equal(a.state(), 'completed');
  assert.equal(reports.length, 2);
  assert.equal(reports[1]?.summary, 'A 的迟到结果');

  // 再推进很久，两个已完成的结果都不能被二次结算。
  await advance(clock, ASYNC_TIMEOUT_MS * 3);
  assert.equal(a.state(), 'completed');
  assert.equal(b.state(), 'completed');
  assert.equal(reports.length, 2);
  assert.equal(terminalEventsFor(events, a.taskId).length, 2);
  assert.equal(terminalEventsFor(events, b.taskId).length, 1);
});
