import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import type {
  BackgroundTaskBus,
  BackgroundTaskBusOptions,
  BackgroundTaskHandle,
  BackgroundTaskLifecycleEvent,
  BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import type {
  BackgroundTaskLedger,
  PersistentTaskLedger,
  TaskLedgerEvent,
} from '../src/background-task-ledger.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { silentTts, type AgentProvider, type BackgroundTaskReport } from '../src/providers.ts';

type TaskKey = { readonly taskId: string; readonly attemptId: string };
type RunnerResult = Awaited<ReturnType<BackgroundTaskRunner['execute']>>;
type Release = (dispose: () => void | Promise<void>) => void;

const QUERY = '帮我查一下明天北京天气';
const CHILD = 'fixture-child';
const PARENT = 'fixture-parent';
const DSH = 'fixture-dsh-session';

function childReply(child = CHILD, parent: string | null = PARENT) {
  return {
    text: '', speech: '', asyncDispatched: true, asyncKind: 'continuable_subagent' as const,
    asyncTargetId: child, asyncChildId: child,
    ...(parent === null ? {} : { asyncParentSessionId: parent }),
  };
}

function keyOf(handle: BackgroundTaskHandle): TaskKey {
  assert.ok(handle.attemptId, '派发应取得账本 attemptId');
  return { taskId: handle.taskId, attemptId: handle.attemptId };
}

function attemptOf(ledger: BackgroundTaskLedger, { taskId, attemptId }: TaskKey) {
  const attempt = ledger.get(taskId)?.attempts.find((entry) => entry.attemptId === attemptId);
  assert.ok(attempt, `账本缺少 ${taskId}:${attemptId}`);
  return attempt;
}

function deliveryId(key: TaskKey): string {
  return `${key.taskId}:${key.attemptId}`;
}

function envelope(key: TaskKey, body: string, childId = CHILD): string {
  return `【TASK_RESULT】\ntaskId=${key.taskId}\nattemptId=${key.attemptId}\nchildId=${childId}\nbody=${body}`;
}

function eventsIn(file: string): TaskLedgerEvent[] {
  return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/u)
    .map((line) => JSON.parse(line) as TaskLedgerEvent);
}

async function ledgerFixture(t: TestContext) {
  const runtime = await import('../src/background-task-ledger.ts');
  assert.equal(typeof runtime.PersistentTaskLedger, 'function');
  const dir = mkdtempSync(join(tmpdir(), 'task-bus-ledger-r2-'));
  const file = join(dir, 'tasks.jsonl');
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    try {
      for (const dispose of cleanup.reverse()) await dispose();
      await flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    file,
    release: (dispose: () => void | Promise<void>) => { cleanup.push(dispose); },
    open(processEpoch = 'bus-r2') {
      let ledger!: PersistentTaskLedger;
      assert.doesNotThrow(() => { ledger = runtime.PersistentTaskLedger.open({ file, processEpoch }); });
      cleanup.push(() => { ledger.close(); });
      return ledger;
    },
  };
}

async function makeBus(options: BackgroundTaskBusOptions, release: Release) {
  const runtime = await import('../src/background-task-bus.ts');
  assert.equal(typeof runtime.BackgroundTaskBus, 'function');
  let bus!: BackgroundTaskBus;
  assert.doesNotThrow(() => { bus = new runtime.BackgroundTaskBus(options); });
  release(() => { bus.dispose(); });
  return bus;
}

test('S15.1 首份早到回调在 handoff 后复核，匹配才先落盘再汇报', async (t) => {
  const fixture = await ledgerFixture(t);
  const ledger = fixture.open();
  const reports: Array<[string | undefined, string, string | undefined]> = [];
  const replies: Array<(reply: RunnerResult) => void> = [];
  fixture.release(() => { for (const resolve of replies) resolve({ text: '' }); });
  const bus = await makeBus({
    ledger,
    runner: { execute: () => new Promise((resolve) => { replies.push(resolve); }) },
    onReport(report) {
      reports.push([report.deliveryId, report.summary, eventsIn(fixture.file).at(-1)?.type]);
    },
  }, fixture.release);

  for (const scenario of [
    { child: 'wrong-child', target: CHILD, reply: childReply(), outcome: 'running' },
    { child: CHILD, target: 'wrong-target', reply: childReply(), outcome: 'running' },
    { child: CHILD, target: CHILD, reply: { text: '本轮同步结果' }, outcome: 'completed' },
    { child: CHILD, target: CHILD, reply: childReply(), outcome: 'completed' },
  ]) {
    const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
    const key = keyOf(handle);
    await flush();
    const resolve = replies[0];
    assert.ok(resolve, 'runner 开始后由测试控制 handoff 时刻');
    assert.equal(attemptOf(ledger, key).state, 'running');
    assert.equal(attemptOf(ledger, key).handoff, undefined);
    const before = readFileSync(fixture.file);
    const reportCount = reports.length;
    assert.doesNotThrow(() => {
      bus.ingestExternalAnnouncement(envelope(key, '首份早到结果', scenario.child), 'happy', undefined, scenario.target);
      bus.ingestExternalAnnouncement(envelope(key, '第二份早到结果'), 'happy', undefined, CHILD);
    });
    assert.deepEqual(readFileSync(fixture.file), before);
    assert.equal(reports.length, reportCount);

    resolve(scenario.reply);
    replies.shift();
    await flush();
    const body = 'asyncDispatched' in scenario.reply ? '首份早到结果' : '本轮同步结果';
    assert.equal(handle.state(), scenario.outcome);
    if (scenario.outcome === 'running') {
      assert.equal(attemptOf(ledger, key).result, undefined);
      assert.equal(reports.length, reportCount);
    } else {
      assert.equal(attemptOf(ledger, key).result?.summary, body);
      assert.deepEqual(reports.slice(reportCount), [[deliveryId(key), body, 'attempt.result']]);
      if ('asyncDispatched' in scenario.reply) {
        assert.deepEqual(eventsIn(fixture.file).filter((event) => event.taskId === key.taskId)
          .map((event) => event.type), ['task.created', 'attempt.started', 'attempt.handoff', 'attempt.result']);
      }
    }
  }
});

test('S15.2 底层明确拒绝取消后原子结算暂存结果并汇报', async (t) => {
  const fixture = await ledgerFixture(t);
  const ledger = fixture.open();
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const trace: unknown[] = [];
  const bus: BackgroundTaskBus = await makeBus({
    ledger,
    runner: {
      async execute() { return childReply(); },
      cancelRunning() {
        trace.push(['host cancel', eventsIn(fixture.file).at(-1)?.type]);
        bus.ingestExternalAnnouncement(envelope(key, '取消待决期间到达的结果'), 'happy', undefined, CHILD);
        trace.push(['host refusal', eventsIn(fixture.file).at(-1)?.type]);
        // cancelRunning 返回 void，fake 宿主以同步异常明确拒绝。
        throw new Error('fixture host explicitly refused cancellation');
      },
    },
    onLifecycle: (event) => { lifecycle.push(event); },
    onReport(report) {
      trace.push(['report', report.taskId, report.attemptId, report.deliveryId, report.summary,
        eventsIn(fixture.file).at(-1)?.type]);
    },
  }, fixture.release);
  const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
  const key = keyOf(handle);
  await flush();
  assert.equal(attemptOf(ledger, key).handoff, 'continuable_subagent');
  const beforeCancel = eventsIn(fixture.file).length;
  assert.doesNotThrow(() => { bus.cancelAll('user_cancel'); });
  await flush();

  assert.deepEqual(trace, [
    ['host cancel', 'attempt.cancel_requested'],
    ['host refusal', 'attempt.result_deferred'],
    ['report', key.taskId, key.attemptId, deliveryId(key), '取消待决期间到达的结果', 'attempt.cancel_rejected'],
  ]);
  assert.deepEqual(eventsIn(fixture.file).slice(beforeCancel).map((event) => event.type), [
    'attempt.cancel_requested', 'attempt.result_deferred', 'attempt.cancel_rejected',
  ]);
  assert.equal(handle.state(), 'completed');
  assert.equal(attemptOf(ledger, key).delivery?.state, 'pending');
  assert.ok(lifecycle.every((event) => event.type !== 'cancelled'));
});

test('S15.3 dispose 保留在途和 unknown 的账本事实，迟到回调只审计', async (t) => {
  const fixture = await ledgerFixture(t);
  const ledger = fixture.open();
  const clock = new VirtualClock();
  const reports: BackgroundTaskReport[] = [];
  const logs: string[] = [];
  const bus = await makeBus({
    ledger, clock, asyncTimeoutMs: 100,
    runner: { async execute() { return childReply(); } },
    onReport: (report) => { reports.push(report); },
    log: (line) => { logs.push(line); },
  }, fixture.release);

  const unknown = keyOf(bus.dispatch({ source: 'tool_call', query: '第一条任务' }));
  await assert.doesNotReject(clock.runUntil(100));
  const running = keyOf(bus.dispatch({ source: 'tool_call', query: '第二条任务' }));
  await flush();
  assert.deepEqual([attemptOf(ledger, unknown).state, attemptOf(ledger, running).state], ['unknown', 'running']);
  for (const key of [unknown, running]) {
    assert.equal(ledger.requestCancel(key.taskId, key.attemptId, 'fixture pending user cancel'), true);
    assert.doesNotThrow(() => {
      bus.ingestExternalAnnouncement(envelope(key, '取消待决时的首份结果'), 'happy', undefined, CHILD);
    });
    assert.equal(attemptOf(ledger, key).deferredResult?.summary, '取消待决时的首份结果');
    assert.equal(attemptOf(ledger, key).cancelRequested, true);
  }
  const before = readFileSync(fixture.file, 'utf8');
  const beforeView = structuredClone(ledger.list());
  const writes = [
    t.mock.method(ledger, 'requestCancel'), t.mock.method(ledger, 'confirmCancelled'),
    t.mock.method(ledger, 'rejectCancel'), t.mock.method(ledger, 'recordResult'),
  ];
  assert.deepEqual(reports, []);

  assert.doesNotThrow(() => { bus.dispose(); });
  const logCount = logs.length;
  assert.doesNotThrow(() => {
    for (const key of [unknown, running]) {
      bus.ingestExternalAnnouncement(envelope(key, '关停后收到的回调'), 'happy', undefined, CHILD);
    }
  });
  await flush();
  assert.equal(readFileSync(fixture.file, 'utf8'), before, '关停和迟到回调不应写账');
  assert.deepEqual(writes.map((write) => write.mock.callCount()), [0, 0, 0, 0]);
  assert.deepEqual(ledger.list(), beforeView);
  assert.deepEqual(reports, []);
  assert.equal(clock.pending, 0);
  assert.ok(logs.length > logCount, '关停后的回调应留下审计');
});

test('S15.4 handoff 落盘失败后本地投影同步进入 unknown', async (t) => {
  const fixture = await ledgerFixture(t);
  const ledger = fixture.open();
  const bind = t.mock.method(ledger, 'bindHandoff', () => { throw new Error('fixture handoff write failed'); });
  const clock = new VirtualClock();
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  let finish!: (result: RunnerResult) => void;
  const reply = new Promise<RunnerResult>((resolve) => { finish = resolve; });
  fixture.release(() => { finish({ text: '' }); });
  const bus = await makeBus({
    ledger, clock, asyncTimeoutMs: 100,
    runner: { execute: () => reply },
    onLifecycle: (event) => { lifecycle.push(event); },
    onReport: (report) => { reports.push(report); },
  }, fixture.release);
  const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
  const key = keyOf(handle);
  await flush();
  assert.equal(handle.state(), 'running');
  assert.doesNotThrow(() => {
    bus.ingestExternalAnnouncement(envelope(key, 'handoff 失败前早到的结果'), 'happy', undefined, CHILD);
  });
  finish(childReply());
  await flush();
  assert.equal(bind.mock.callCount(), 1);
  assert.equal(attemptOf(ledger, key).state, 'unknown');
  assert.equal(attemptOf(ledger, key).result, undefined);
  assert.deepEqual([handle.state(), bus.activeCount(), clock.pending], ['unknown', 0, 0]);
  assert.deepEqual(lifecycle.map((event) => [event.type, event.taskId, event.attemptId]),
    ['queued', 'running', 'unknown'].map((type) => [type, key.taskId, key.attemptId]));
  assert.deepEqual(reports, []);
});

test('S15.4 容量淘汰写 unknown 失败时仍取消被淘汰的计时器', async (t) => {
  const fixture = await ledgerFixture(t);
  const ledger = fixture.open();
  const clock = new VirtualClock();
  const logs: string[] = [];
  let auditStart = 0;
  const unknown = t.mock.method(ledger, 'markUnknown', () => {
    auditStart = logs.length;
    throw new Error('fixture unknown write failed');
  });
  const reports: BackgroundTaskReport[] = [];
  fixture.release(async () => { await clock.runUntil(100); });
  const bus = await makeBus({
    ledger, clock, maxAsyncPending: 1, asyncTimeoutMs: 100,
    runner: { async execute(req) { return childReply(req.query); } },
    onReport: (report) => { reports.push(report); },
    log: (line) => { logs.push(line); },
  }, fixture.release);
  const evicted = keyOf(bus.dispatch({ source: 'tool_call', query: 'child-first' }));
  await flush();
  assert.equal(clock.pending, 1);
  const newest = keyOf(bus.dispatch({ source: 'tool_call', query: 'child-second' }));
  await flush();
  assert.deepEqual(unknown.mock.calls.map(({ arguments: args }) => args.slice(0, 2)), [[evicted.taskId, evicted.attemptId]]);
  assert.ok(logs.slice(auditStart).some((line) => line.includes(evicted.taskId) || line.includes(evicted.attemptId)),
    '账本写入失败应审计被淘汰的任务');
  assert.equal(attemptOf(ledger, evicted).state, 'running');
  assert.equal(attemptOf(ledger, newest).state, 'running');
  assert.deepEqual(reports, []);
  assert.equal(clock.pending, 1, '淘汰失败后只保留新任务的等待计时器');
});

test('S15.5 无信封回调只兼容可唯一归属的当进程首次派发', async (t) => {
  const fixture = await ledgerFixture(t);
  const old = fixture.open('previous-process');
  let recovered!: TaskKey;
  assert.doesNotThrow(() => {
    recovered = old.create({ query: '查旧任务', source: 'tool_call', silent: false });
    old.start(recovered.taskId, recovered.attemptId);
    old.bindHandoff(recovered.taskId, recovered.attemptId, {
      kind: 'continuable_subagent', delegated: true, asyncTargetId: 'old-child', childId: 'old-child',
      parentSessionId: PARENT, dshSessionId: DSH,
    });
    old.close();
  });
  const ledger = fixture.open();
  assert.doesNotThrow(() => { ledger.markRecoveredUnknown(ledger.processEpoch); });
  const reported: unknown[] = [];
  const bus = await makeBus({
    ledger,
    runner: { async execute(req) { return childReply(req.query); } },
    onReport(report) {
      reported.push([report.taskId, report.attemptId, report.deliveryId, report.summary,
        eventsIn(fixture.file).at(-1)?.type]);
    },
  }, fixture.release);
  const a = keyOf(bus.dispatch({ source: 'tool_call', query: CHILD }));
  const b = keyOf(bus.dispatch({ source: 'tool_call', query: CHILD }));
  const targetMatch = keyOf(bus.dispatch({ source: 'tool_call', query: 'target-child' }));
  await flush();
  const before = readFileSync(fixture.file);
  assert.doesNotThrow(() => {
    bus.ingestExternalAnnouncement('归属恢复任务的旧回调', 'happy', undefined, 'old-child');
    bus.ingestExternalAnnouncement('同 child 的多条执行无法区分', 'happy', undefined, CHILD);
  });
  assert.deepEqual(readFileSync(fixture.file), before);
  assert.deepEqual(reported, []);
  assert.equal(attemptOf(ledger, recovered).state, 'unknown');
  assert.deepEqual([attemptOf(ledger, a).state, attemptOf(ledger, b).state], ['running', 'running']);

  assert.doesNotThrow(() => { bus.ingestExternalAnnouncement('已经核对清楚', 'happy', undefined, 'target-child'); });
  const fifo = keyOf(bus.dispatch({ source: 'tool_call', query: 'fifo-child' }));
  const later = keyOf(bus.dispatch({ source: 'tool_call', query: 'later-child' }));
  await flush();
  // 清出另两条执行，再用没有 target 的回调走旧 FIFO 路径。
  assert.doesNotThrow(() => {
    bus.ingestExternalAnnouncement(envelope(a, '甲任务完成'), 'happy', undefined, CHILD);
    bus.ingestExternalAnnouncement(envelope(b, '乙任务完成'), 'happy', undefined, CHILD);
    bus.ingestExternalAnnouncement('已经整理好', 'happy');
  });
  const expected: ReadonlyArray<readonly [TaskKey, string]> = [
    [targetMatch, '已经核对清楚'], [a, '甲任务完成'], [b, '乙任务完成'], [fifo, '已经整理好'],
  ];
  assert.deepEqual(reported, expected.map(([key, summary]) =>
    [key.taskId, key.attemptId, deliveryId(key), summary, 'attempt.result']));
  assert.equal(attemptOf(ledger, targetMatch).delivery?.state, 'pending');
  assert.equal(attemptOf(ledger, fifo).delivery?.state, 'pending');
  assert.equal(attemptOf(ledger, later).state, 'running');
});

test('S15.5 无账本 runner 的默认 note 保持 undefined', async (t) => {
  const notes: Array<string | undefined> = [];
  const reports: BackgroundTaskReport[] = [];
  const bus = await makeBus({
    runner: { async execute(req) { notes.push(req.note); return { text: '查完了' }; } },
    onReport: (report) => { reports.push(report); },
  }, (dispose) => { t.after(dispose); });
  const first = bus.dispatch({ query: QUERY, source: 'tool_call' });
  const second = bus.dispatch({ query: QUERY, source: 'tool_call', note: '保留注记' });
  await flush();
  assert.deepEqual([first.state(), second.state()], ['completed', 'completed']);
  assert.deepEqual(reports.map((report) => [report.taskId, report.attemptId, report.deliveryId]),
    [first, second].map(({ taskId }) => [taskId, undefined, undefined]));
  assert.deepEqual(notes, [undefined, '保留注记']);
});

test('S15.6 生产 Live 首次 handoff 持久化双会话索引并支持续作', async (t) => {
  const fixture = await ledgerFixture(t);
  const ledger = fixture.open();
  const { assembleStreamingAgent } = await import('../src/runtime/pipeline-assembly.ts');
  assert.equal(typeof assembleStreamingAgent, 'function');
  const scenarios = [
    { child: 'complete-child', parent: PARENT, session: DSH },
    { child: 'no-parent-child', parent: null, session: DSH },
    { child: 'no-main-child', parent: PARENT, session: null },
  ];
  let sessionId: string | null = null;
  let calls = 0;
  const host = {
    name: 'fake-dsh',
    get sessionId() { return sessionId; },
    async reply() {
      const scenario = scenarios[calls++];
      if (scenario === undefined) throw new Error('unexpected fake host turn');
      sessionId = scenario.session;
      return { ...childReply(scenario.child, scenario.parent), sessionId };
    },
    setAnnouncer() {},
  } satisfies AgentProvider;

  let pipeline!: ReturnType<typeof assembleStreamingAgent>;
  assert.doesNotThrow(() => {
    pipeline = assembleStreamingAgent({
      plan: {
        mode: 'live', explicit: true, useOmniPlayback: true, useOmniProbeOnly: false,
        useCascadeFastLane: false, cascadeKey: '', notes: [],
      },
      env: { LIVE_API_KEY: 'fixture-key', VOICE_REFINE_ASR_CORPUS: '0' },
      dshAgent: host, tts: silentTts(24_000), activity: { last: 0, inflight: 0 },
      memory: () => '', taskStatus: () => '', audit: () => {}, log: () => {},
      speculate: false, refineAsr: null, ledger,
    });
  });
  fixture.release(() => { pipeline.dispose(); });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => ({
      sampleRate: 24_000, transcript: () => '', chunks: (async function* () {})(),
      delegateReason: () => 'task', delegateText: () => QUERY,
    }),
    canSpeakBackground: () => false,
    updateDynamicContext: () => {},
    discard: () => {},
  };
  const engine = pipeline.engine;
  assert.ok(engine);
  pipeline.agent.attachAudioLane?.(lane);
  for (let i = 1; i <= scenarios.length; i++) {
    await assert.doesNotReject(async () => {
      for await (const _event of engine.respond({
        text: QUERY, no: asTurnNo(i), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false,
      }, new AbortController().signal)) {
        // 排空前台，后台派发在独立的执行槽。
      }
    });
    await flush();
  }
  assert.equal(calls, scenarios.length);
  const [complete, missingParent, missingSession] = scenarios.map(({ child }) => {
    const task = ledger.list().find((entry) => entry.attempts.some((attempt) => attempt.childId === child));
    assert.ok(task, `生产派发应持久绑定 ${child}`);
    assert.doesNotThrow(() => {
      ledger.markUnknown(task.taskId, task.activeAttemptId, 'fixture host detached');
    });
    const attempt = attemptOf(ledger, { taskId: task.taskId, attemptId: task.activeAttemptId });
    assert.equal(attempt.state, 'unknown');
    return { attempt, canContinue: ledger.canContinue(task.taskId) };
  });
  assert.ok(complete && missingParent && missingSession);
  assert.deepEqual([complete.attempt.parentSessionId, complete.attempt.dshSessionId, complete.canContinue],
    [PARENT, DSH, true]);
  assert.deepEqual([missingParent.attempt.parentSessionId, missingParent.canContinue], [undefined, false]);
  assert.deepEqual([missingSession.attempt.dshSessionId, missingSession.canContinue], [undefined, false]);
});

// 覆盖矩阵
// S15.1 / R2-H6 → S15.1 首份早到回调在 handoff 后复核，匹配才先落盘再汇报
// S15.2 / R2-H7（拒绝分支） → S15.2 底层明确拒绝取消后原子结算暂存结果并汇报
// S15.3 / R2-H8 → S15.3 dispose 保留在途和 unknown 的账本事实，迟到回调只审计
// S15.4 / R2-M3、S15.1 / R2-H6（handoff 写失败） → S15.4 handoff 落盘失败后本地投影同步进入 unknown
// S15.4 / R2-M3 → S15.4 容量淘汰写 unknown 失败时仍取消被淘汰的计时器
// S15.5 / R2-M4 → S15.5 无信封回调只兼容可唯一归属的当进程首次派发
// S15.5 / R2-M4 → S15.5 无账本 runner 的默认 note 保持 undefined
// S15.6 / R2-H2 → S15.6 生产 Live 首次 handoff 持久化双会话索引并支持续作
