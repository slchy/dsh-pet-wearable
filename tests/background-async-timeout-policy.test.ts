/**
 * `BackgroundTaskBus` 异步等待的**策略**：默认不设硬上限、0 明确关闭，
 * 同 `asyncTargetId` 的任务按目标共享一次等待结算。
 *
 * 与 `background-async-lifecycle.test.ts` 的分工：
 * - 那边钉的是「显式正值超时」和「正常回调」的生命周期；
 * - 这里钉的是「不给上限就不许自己编一个」的默认值，以及同目标多条
 *   异步任务不能各自超时、各自墓碑、各自报失败。
 *
 * 时间只走真实的 `VirtualClock`；总线是生产那一份，不重写实现、不 mock
 * `clock.after`。当前实现把缺省/0 回落到 10 分钟，并且给每条任务各挂一个
 * 计时器，因此本文件应当是有效 RED。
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
  options: Omit<BackgroundTaskBusOptions, 'clock' | 'now'>,
): BackgroundTaskBus {
  return new BackgroundTaskBus({
    ...options,
    clock,
    now: () => clock.now(),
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

/** `asyncPending` 是契约里的等待集合；兼容未来用 Set 实现的版本。 */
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

test('对照：显式正值上限仍由 VirtualClock 驱动，到期只失败一次，迟到回调不复活', async () => {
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

  assert.equal(clock.pending, 1, '显式正值必须挂一个等待上限');
  assert.equal(clock.nextDue(clock.now() + ASYNC_TIMEOUT_MS), ASYNC_TIMEOUT_MS);

  await advance(clock, ASYNC_TIMEOUT_MS - 1);
  assert.equal(task.state(), 'running', '未到上限不得提前结算');
  assert.equal(reports.length, 0);
  assert.equal(clock.pending, 1);

  await advance(clock, 1);
  assert.equal(task.state(), 'failed', '等待 dsh 回调超时按失败结算');
  assert.equal(pendingAsyncCount(bus), 0, '到期必须离开等待集合');
  assert.equal(clock.pending, 0, '到期后计时器不能继续挂着');
  assert.equal(bus.activeCount(), 0);
  assert.equal(terminalEventsFor(events, task.taskId).length, 1, '超时只结算一次');
  assert.equal(failureReports(reports).length, 1);
  assert.equal(reports.length, 1, '一次超时只汇报一次失败');

  const settledState = task.state();
  const settledReports = reports.length;
  const settledTerminals = terminalEventsFor(events, task.taskId).length;
  bus.ingestExternalAnnouncement('迟到的结果', undefined, '显式等三十秒', 'sub-explicit-timeout');
  await flush();
  assert.equal(task.state(), settledState, '迟到回调不得复活终态');
  assert.equal(reports.length, settledReports, '迟到回调不得再汇报');
  assert.equal(
    terminalEventsFor(events, task.taskId).length,
    settledTerminals,
    '迟到回调不得二次结算',
  );
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(held.calls.length, 1, '迟到回调不得重跑');
});

test('对照：正常异步回调会取消显式上限，之后推进时钟不再产生第二次结算', async () => {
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
    assert.equal(handle.state(), 'failed', '全部到期后同目标任务都应离开 running');
  }
  assert.equal(
    failureReports(reports).length,
    1,
    '同目标全部到期只能汇报一次失败，不能一条任务报一次',
  );
  assert.equal(reports.length, 1);
  assert.equal(pendingAsyncCount(bus), 0, '目标级等待到期后不能残留挂起任务');
  assert.equal(clock.pending, 0, '目标级等待到期后不能残留计时器');
  assert.equal(bus.activeCount(), 0);
  assert.equal(bus.hasActiveReportable(), false);

  const states = handles.map((handle) => handle.state());
  const reportCount = reports.length;
  const terminalCounts = handles.map(
    (handle) => terminalEventsFor(events, handle.taskId).length,
  );
  bus.ingestExternalAnnouncement('迟到的合并总结', undefined, '第1卷', targetId);
  await flush();
  assert.deepEqual(handles.map((handle) => handle.state()), states, '迟到回调不复活');
  assert.equal(reports.length, reportCount, '迟到回调不再汇报');
  assert.deepEqual(
    handles.map((handle) => terminalEventsFor(events, handle.taskId).length),
    terminalCounts,
    '迟到回调不二次结算',
  );
  assert.equal(pendingAsyncCount(bus), 0);
}

test('两条同 asyncTargetId 的任务共享目标级等待：全部到期只汇报一次失败', async () => {
  await assertSharedTargetExpiry(2);
});

test('三条同 asyncTargetId 的任务共享目标级等待：全部到期只汇报一次失败', async () => {
  await assertSharedTargetExpiry(3);
});

test('单个超时不得提前墓碑化仍有同伴运行的目标：全部到期前不按目标报失败', async () => {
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

  // 到第一条自己的期限。若第二条仍在 running，目标就还没「全部到期」：
  // 单个超时不得提前把目标记成已结算并报一次失败。
  await advance(clock, ASYNC_TIMEOUT_MS / 2);
  if (second.state() === 'running') {
    assert.equal(
      failureReports(reports).length,
      0,
      '还有同伴在跑时，单个超时不得提前墓碑化目标、提前汇报失败',
    );

    // 再等到第二条自己的期限：这时才允许按目标结算一次失败。
    await advance(clock, ASYNC_TIMEOUT_MS / 2);
    assert.equal(second.state(), 'failed');
    assert.equal(failureReports(reports).length, 1, '全部到期只汇报一次失败');
  } else {
    // 另一种合法策略是目标级计时器把整组一起到期；那也不能只报半组。
    assert.equal(first.state(), 'failed');
    assert.equal(second.state(), 'failed');
    assert.equal(failureReports(reports).length, 1);
  }
  assert.equal(pendingAsyncCount(bus), 0);
  assert.equal(clock.pending, 0);
  assert.equal(bus.activeCount(), 0);

  const states = [first.state(), second.state()];
  const reportCount = reports.length;
  const terminalCounts = [
    terminalEventsFor(events, first.taskId).length,
    terminalEventsFor(events, second.taskId).length,
  ];
  bus.ingestExternalAnnouncement('迟到的合并总结', undefined, '卷一', targetId);
  await flush();
  assert.deepEqual([first.state(), second.state()], states, '迟到回调不复活');
  assert.equal(reports.length, reportCount, '迟到回调不再汇报');
  assert.deepEqual(
    [
      terminalEventsFor(events, first.taskId).length,
      terminalEventsFor(events, second.taskId).length,
    ],
    terminalCounts,
    '迟到回调不二次结算',
  );
});

test('不同 asyncTargetId 各自计时：一个超时不连坐另一个，正常回调仍可完成', async () => {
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
  assert.equal(a.state(), 'failed');
  assert.equal(b.state(), 'running', 'A 超时不得把 B 一起结算');
  assert.equal(failureReports(reports).length, 1);
  assert.equal(pendingAsyncCount(bus), 1);
  assert.equal(clock.pending, 1, 'B 的等待上限仍应挂着');

  bus.ingestExternalAnnouncement('B 的正常结果', undefined, '目标 B 的问题', 'sub-B');
  await flush();
  assert.equal(b.state(), 'completed', 'A 的目标墓碑不得挡住 B 的正常回调');
  assert.equal(a.state(), 'failed');
  assert.equal(reports.length, 2);
  assert.equal(reports[1]?.summary, 'B 的正常结果');
  assert.equal(clock.pending, 0);

  // 再推进很久，A 的失败和 B 的完成都不能被二次结算或复活。
  await advance(clock, ASYNC_TIMEOUT_MS * 3);
  assert.equal(a.state(), 'failed');
  assert.equal(b.state(), 'completed');
  assert.equal(reports.length, 2);
  assert.equal(terminalEventsFor(events, a.taskId).length, 1);
  assert.equal(terminalEventsFor(events, b.taskId).length, 1);
});