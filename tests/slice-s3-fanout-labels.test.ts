import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  BackgroundTaskBus,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRequest,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { buildLiveReportPrompt, PERSONA_NAME } from '../src/persona.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
} from '../src/pipelines/live-session-store.ts';
import type { AgentAnnouncer, AgentAudioAnswer, AgentProvider, BackgroundTaskReport } from '../src/providers.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AsyncDispatchTarget } from '../src/session/types.ts';
import type { AttemptRef } from '../src/task-identity.ts';
import { createFakeSdkHarness } from './helpers/fake-sdk.ts';

const SESSION = 's3-parent';
const GENERATION = 7;
const QUERY = '帮我查借阅截止日、展览地点和末班车时间';
const PRIMARY = '借阅 截止日';
const SIBLING = '展览 地点';
const THIRD = '末班车时间';
const PRIMARY_TARGET = 'child-library';
const SIBLING_TARGET = 'child-gallery';
const THIRD_TARGET = 'child-transit';

const HOST_FACTS = [
  { type: 'subagent/catalog', key: 'childId', kind: 'continuable_subagent' },
  { type: 'job/registered', key: 'jobId', kind: 'job' },
] as const;

function hostTarget(kind: AsyncDispatchTarget['kind'], targetId: string, label?: string): AsyncDispatchTarget {
  return {
    targetId,
    kind,
    ...(kind === 'continuable_subagent' ? { childId: targetId } : {}),
    ...(label === undefined ? {} : { label }),
  };
}

function startAsk(router: TurnRouter, turn: number, generation = GENERATION): void {
  router.beginAsk(turn);
  void router.armForeground(null, QUERY);
  router.noteTurnStart(turn, generation);
}

for (const { type, key, kind } of HOST_FACTS) {
  function observe(router: TurnRouter, targetId: string, label: unknown, generation = GENERATION): void {
    router.observeHostFact({ type, data: { [key]: targetId, label } }, SESSION, SESSION, generation);
  }

  test('S3-1/S3-2 ' + type + ' 单行化并按 Unicode 码点截断标签', () => {
    const router = new TurnRouter();
    startAsk(router, 1);
    const retained = '查 证' + '甲'.repeat(56) + '🚆';
    observe(router, 'long', ' \t查\r\n　证' + '甲'.repeat(56) + '🚆✂尾部  ');
    observe(router, 'short', '　另一个\t 目标\r\n ');

    const dispatches = router.readAsyncDispatches(GENERATION);
    const label = dispatches[0]?.label;
    assert.ok(label);
    assert.equal([...label].length, 60);
    assert.deepEqual(dispatches, [
      hostTarget(kind, 'long', retained),
      hostTarget(kind, 'short', '另一个 目标'),
    ]);
  });

  test('S3-1/S3-2 ' + type + ' 的空串、空白、非字符串与缺失标签均省略键', () => {
    const router = new TurnRouter();
    startAsk(router, 1);
    observe(router, 'empty', '');
    observe(router, 'blank', ' \t\r\n　');
    observe(router, 'number', 42);
    router.observeHostFact({ type, data: { [key]: 'absent' } }, SESSION, SESSION, GENERATION);
    const dispatches = router.readAsyncDispatches(GENERATION);
    assert.deepEqual(dispatches, ['empty', 'blank', 'number', 'absent'].map((id) => hostTarget(kind, id)));
    for (const dispatch of dispatches) assert.equal(Object.hasOwn(dispatch, 'label'), false);
  });

  test('S3-3 ' + type + ' 的重复记录保留最新合法标签', () => {
    const router = new TurnRouter();
    startAsk(router, 1);
    observe(router, 'first', '旧标签');
    observe(router, 'second', '另一条');
    observe(router, 'first', '\t新\n 标签  ');
    observe(router, 'first', '');
    observe(router, 'first', '　\n');
    observe(router, 'first', { value: '无效' });

    assert.deepEqual(router.readAsyncDispatches(GENERATION), [
      hostTarget(kind, 'first', '新 标签'),
      hostTarget(kind, 'second', '另一条'),
    ]);
  });

  test('S3-3 ' + type + ' 的同名目标不继承上一轮或上一代标签', () => {
    const router = new TurnRouter();
    startAsk(router, 1);
    observe(router, 'reused', '第一轮');
    const first = router.readAsyncDispatches(GENERATION);
    router.finishForeground();

    startAsk(router, 2);
    observe(router, 'reused', '');
    const second = router.readAsyncDispatches(GENERATION);
    observe(router, 'reused', '第二轮');
    const beforeReset = router.readAsyncDispatches(GENERATION);
    router.finishForeground();
    router.clearTurnState();

    // 换代后、首次 beginAsk 前也能开前台窗口，单独验证 clearTurnState 的清理责任。
    void router.armForeground(null, QUERY);
    router.noteTurnStart(3, GENERATION + 1);
    observe(router, 'reused', '旧代迟到', GENERATION);
    observe(router, 'reused', undefined, GENERATION + 1);
    const afterReset = router.readAsyncDispatches(GENERATION + 1);

    assert.deepEqual([second, afterReset], [
      [hostTarget(kind, 'reused')],
      [hostTarget(kind, 'reused')],
    ]);
    assert.deepEqual([first, beforeReset], [
      [hostTarget(kind, 'reused', '第一轮')],
      [hostTarget(kind, 'reused', '第二轮')],
    ]);
  });
}

test('S3-2 已配对的 send_message 目标仍携带同一 child 的宿主标签', () => {
  const router = new TurnRouter();
  startAsk(router, 1);
  for (const [childId, label] of [[PRIMARY_TARGET, PRIMARY], [SIBLING_TARGET, SIBLING]] as const) {
    router.observeHostFact({
      type: 'subagent/catalog',
      data: { childId, label },
    }, SESSION, SESSION, GENERATION);
  }
  router.observeToolReceipt('tool/call', {
    turn: 1, name: 'send_message', callId: 'send-library', targetId: PRIMARY_TARGET,
  });
  router.observeToolReceipt('tool/result', {
    turn: 1, callId: 'send-library', targetId: PRIMARY_TARGET, accepted: true,
  });

  assert.deepEqual(router.readAsyncDispatches(GENERATION), [
    hostTarget('continuable_subagent', PRIMARY_TARGET, PRIMARY),
  ]);
});

test('S3-2 DshSession.ask 经 SDK 保留每条扇出目标的独立标签', async (t) => {
  const { session, plans } = createFakeSdkHarness(t, { prefix: 's3-labels-', parentSessionId: SESSION });
  plans.set(QUERY, {
    turn: 1,
    emit(sdk, sessionId) {
      sdk.event(sessionId, 'subagent/catalog', { childId: PRIMARY_TARGET, label: '\t借阅\n截止日 ' });
      sdk.event(sessionId, 'subagent/catalog', { childId: SIBLING_TARGET, label: '展览  地点' });
      sdk.event(sessionId, 'subagent/catalog', { childId: THIRD_TARGET, label: ' 末班车时间 ' });
    },
  });
  plans.set('再查借阅', {
    turn: 2,
    emit(sdk, sessionId) {
      sdk.event(sessionId, 'subagent/catalog', { childId: PRIMARY_TARGET });
    },
  });

  const result = await session.ask(QUERY);
  const next = await session.ask('再查借阅');
  assert.deepEqual(next.asyncDispatches, [{
    ...hostTarget('continuable_subagent', PRIMARY_TARGET), parentSessionId: SESSION,
  }]);
  assert.deepEqual(result.asyncDispatches, [
    hostTarget('continuable_subagent', PRIMARY_TARGET, PRIMARY),
    hostTarget('continuable_subagent', SIBLING_TARGET, SIBLING),
    hostTarget('continuable_subagent', THIRD_TARGET, THIRD),
  ].map((target) => ({ ...target, parentSessionId: SESSION })));
  assert.equal(result.asyncTargetId, undefined);
});

const HANDOFF_PATHS = ['runner', 'external', 'retry'] as const;
type HandoffPath = typeof HANDOFF_PATHS[number];

function child(targetId: string, label?: string): AsyncDispatchTarget {
  return { ...hostTarget('continuable_subagent', targetId, label), parentSessionId: SESSION };
}

async function handoff(
  t: TestContext,
  path: HandoffPath,
  targets: readonly AsyncDispatchTarget[],
  silent = false,
) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const events: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  let runnerCalls = 0;
  const bus = new BackgroundTaskBus({
    ledger,
    nativeSpeechFallbackMs: 0,
    runner: {
      async execute() {
        runnerCalls += 1;
        return { text: '', speech: '', asyncDispatched: true, asyncDispatches: targets };
      },
    },
    onLifecycle: (event) => { events.push(event); },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => bus.dispose());
  const request = { query: QUERY, source: 'tool_call', silent } satisfies BackgroundTaskRequest;
  let ref: AttemptRef;
  if (path === 'retry') {
    const previous = ledger.create(request);
    ledger.markUnknown(previous.taskId, previous.attemptId, '宿主回执缺失');
    ref = ledger.retry(previous.taskId, '用户重试');
    ledger.start(ref.taskId, ref.attemptId);
    const outcome = bus.adoptRetryHandoff({ ...request, ...ref }, {
      asyncDispatches: targets,
      handoffToken: bus.beginExternalHandoff(ref),
    });
    assert.deepEqual(outcome, { ok: true });
  } else {
    const handle = path === 'external'
      ? bus.adoptDispatched(request, {
          asyncDispatches: targets,
          handoffToken: bus.beginExternalHandoff(),
        })
      : bus.dispatch(request);
    assert.ok(handle.attemptId);
    ref = { taskId: handle.taskId, attemptId: handle.attemptId };
  }
  await setImmediate();
  assert.equal(runnerCalls, path === 'runner' ? 1 : 0);
  return { bus, ledger, events, reports, ref };
}

function targetsInLedger(ledger: InMemoryBackgroundTaskLedgerV2, expectedTargetIds: readonly string[]) {
  const rows = ledger.list().map((task) => {
    const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    assert.ok(attempt?.binding?.asyncTargetId, '每个扇出目标必须有独立的账本绑定');
    return [attempt.binding.asyncTargetId, { taskId: task.taskId, attemptId: attempt.attemptId }] as const;
  });
  assert.deepEqual(rows.map(([targetId]) => targetId).sort(), [...expectedTargetIds].sort());
  assert.equal(new Set(rows.map(([, ref]) => ref.taskId)).size, expectedTargetIds.length);
  return new Map(rows);
}

function lifecycleQueries(events: readonly BackgroundTaskLifecycleEvent[], ref: AttemptRef) {
  return events.filter((event) => event.taskId === ref.taskId && (event.type === 'queued' || event.type === 'running'))
    .map(({ type, attemptId, query }) => [type, attemptId, query]);
}

for (const path of HANDOFF_PATHS) {
  test('S3-4 ' + path + ' 扇出按目标标签落账并更新主任务的查询', async (t) => {
    const { bus, ledger, events, reports, ref } = await handoff(t, path, [
      child(PRIMARY_TARGET, ' 借阅\t截止日 '),
      child(SIBLING_TARGET, ' \n展览　地点\t'),
      child(THIRD_TARGET),
    ]);
    const byTarget = targetsInLedger(ledger, [PRIMARY_TARGET, SIBLING_TARGET, THIRD_TARGET]);
    assert.deepEqual(byTarget.get(PRIMARY_TARGET), ref);
    const labeled = byTarget.get(SIBLING_TARGET)!;
    const unlabeled = byTarget.get(THIRD_TARGET)!;
    const body = '借阅日期已核对。';
    callback(bus, ref, PRIMARY_TARGET, body);
    assert.deepEqual({
      refined: events.filter((event) => event.type === 'label_refined'),
      siblingQueries: [labeled, unlabeled].map(({ taskId }) => ledger.get(taskId)?.query),
      siblingLifecycle: [labeled, unlabeled].map((sibling) => lifecycleQueries(events, sibling)),
      primaryReportQueries: reports.map(({ query }) => query),
    }, {
      refined: [{ type: 'label_refined', ...ref, query: PRIMARY, silent: false, source: 'tool_call' }],
      siblingQueries: [SIBLING, QUERY],
      siblingLifecycle: [
        [['queued', labeled.attemptId, SIBLING], ['running', labeled.attemptId, SIBLING]],
        [['queued', unlabeled.attemptId, QUERY], ['running', unlabeled.attemptId, QUERY]],
      ],
      primaryReportQueries: [PRIMARY],
    });
  });

  for (const [description, labels, silent] of [
    ['带标签的单目标', [PRIMARY], false],
    ['不带标签的单目标', [undefined], false],
    ['不带标签的扇出', [undefined, undefined], false],
    ['主标签与原查询相同的扇出', [QUERY, undefined], false],
    ['静默扇出', [PRIMARY, undefined], true],
  ] as const) {
    test('S3-4/S3-8 守护 ' + path + ' ' + description + ' 保留原查询', async (t) => {
      const targets = labels.map((label, index) => child('child-guard-' + index, label));
      const { ledger, events, ref, bus, reports } = await handoff(t, path, targets, silent);
      const byTarget = targetsInLedger(ledger, targets.map(({ targetId }) => targetId));
      assert.deepEqual(byTarget.get('child-guard-0'), ref);
      assert.deepEqual(events.filter((event) => event.type === 'label_refined'), []);
      for (const { targetId } of targets.slice(1)) {
        const sibling = byTarget.get(targetId)!;
        assert.equal(ledger.get(sibling.taskId)?.query, QUERY);
        assert.deepEqual(lifecycleQueries(events, sibling), [
          ['queued', sibling.attemptId, QUERY],
          ['running', sibling.attemptId, QUERY],
        ]);
      }
      if (silent) {
        assert.equal(ledger.get(ref.taskId)?.query, QUERY);
        assert.deepEqual(reports, []);
        assert.deepEqual(ledger.outbox.listAll(), []);
        assert.ok(events.filter((event) => event.taskId === ref.taskId).every((event) => event.query === QUERY));
      } else {
        callback(bus, ref, 'child-guard-0', '已核对完成');
        assertReportAndOutbox(ledger, reports, ref, QUERY, '已核对完成');
      }
    });
  }
}

function callback(bus: BackgroundTaskBus, ref: AttemptRef, targetId: string, body: string): void {
  bus.ingestExternalAnnouncement(body, undefined, undefined, targetId, {
    ...ref,
    targetId,
    childId: targetId,
  });
}

function assertReportAndOutbox(
  ledger: InMemoryBackgroundTaskLedgerV2,
  reports: readonly BackgroundTaskReport[],
  ref: AttemptRef,
  query: string,
  summary: string,
): void {
  const announcements = ledger.outbox.listAll();
  assert.deepEqual({
    reports: reports.map(({ taskId, attemptId, query, summary }) => ({ taskId, attemptId, query, summary })),
    announcements: announcements.map(({ sourceRefs, payload }) => ({
      sourceRefs, query: payload.query, speech: payload.speech,
    })),
  }, {
    reports: [{ ...ref, query, summary }],
    announcements: [{ sourceRefs: [ref], query, speech: summary }],
  });
  assert.equal(reports[0]?.announceId, announcements[0]?.announceId);
}

for (const settlement of ['正常回调', '原生结算后自发播报'] as const) {
  test('S3-6 ' + settlement + ' 使用主标签写报告与 Outbox', async (t) => {
    const { bus, ledger, events, reports, ref } = await handoff(t, 'runner', [
      child(PRIMARY_TARGET, PRIMARY),
      child(SIBLING_TARGET, SIBLING),
    ]);
    const body = '借阅可续期一周。';
    if (settlement === '原生结算后自发播报') {
      assert.equal(bus.settleNativeExecution({
        targetId: PRIMARY_TARGET,
        kind: 'continuable_subagent',
        status: 'completed',
        detail: body,
      }), true);
      assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'completed');
      assert.deepEqual(reports, []);
      assert.deepEqual(ledger.outbox.listAll(), []);
      bus.ingestExternalAnnouncement(body, undefined, undefined, PRIMARY_TARGET, {
        targetId: PRIMARY_TARGET,
        sourceKind: 'subagent-settled',
        status: 'completed',
      });
    } else {
      callback(bus, ref, PRIMARY_TARGET, body);
      assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'completed');
    }
    assertReportAndOutbox(ledger, reports, ref, PRIMARY, body);
    assert.deepEqual(events.filter((event) => event.type === 'completed').map((event) => event.query), [PRIMARY]);
  });
}

const TASK = { taskId: 's3-live-task', attemptId: 'current-attempt' };
const REFINE = { type: 'task.query_refined', ...TASK, query: PRIMARY } as const;

function liveTask(
  status: 'queued' | 'running' | 'unknown' | 'completed' | 'failed' | 'cancelled',
  silent = false,
) {
  const state = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.seeded',
    ...TASK,
    source: 'tool_call',
    query: QUERY,
    state: status,
    executed: status === 'completed',
    delivered: silent ? 'silent' : 'pending',
  }).state;
  assert.equal(state.tasks[TASK.taskId]?.state, status);
  assert.equal(state.tasks[TASK.taskId]?.query, QUERY);
  return state;
}

for (const status of ['queued', 'running', 'unknown'] as const) {
  test('S3-5 精化 ' + status + ' 的当前尝试并同步快照', () => {
    const before = liveTask(status);
    const { state, effects } = reduceLiveSession(before, { ...REFINE, query: '\t借阅\r\n　截止日  ' });
    assert.equal(before.tasks[TASK.taskId]?.query, QUERY);
    assert.deepEqual({
      query: state.tasks[TASK.taskId]?.query,
      state: state.tasks[TASK.taskId]?.state,
      attemptId: state.tasks[TASK.taskId]?.attemptId,
      delivered: state.tasks[TASK.taskId]?.delivered,
    }, { query: PRIMARY, state: status, attemptId: TASK.attemptId, delivered: 'pending' });
    const snapshot = projectOmniSnapshot(state);
    assert.ok(snapshot.includes('查询：' + PRIMARY + ' | 状态=' + status));
    assert.ok(!snapshot.includes(QUERY));
    assert.equal(state.lastSnapshot, snapshot);
    assert.deepEqual(effects, [{ type: 'sync_omni_snapshot', snapshot }]);
  });
}

test('S3-5 守护终态、静默、旧代际、旧尝试与无效查询都不推送快照', () => {
  const running = liveTask('running');
  const oldEpoch = reduceLiveSession(running, { type: 'lane.replaced' }).state;
  assert.ok(oldEpoch.tasks[TASK.taskId]);
  assert.notEqual(oldEpoch.tasks[TASK.taskId]?.epoch, oldEpoch.epoch);
  for (const [description, state, event] of [
    ['completed', liveTask('completed'), REFINE],
    ['failed', liveTask('failed'), REFINE],
    ['cancelled', liveTask('cancelled'), REFINE],
    ['silent', liveTask('running', true), REFINE],
    ['previous epoch', oldEpoch, REFINE],
    ['previous attempt', running, { ...REFINE, attemptId: 'previous-attempt' }],
    ['blank query', running, { ...REFINE, query: '　\r\n\t ' }],
    ['unchanged query', running, { ...REFINE, query: QUERY }],
    ['unchanged after normalization', running, { ...REFINE, query: '\n ' + QUERY + '\t' }],
  ] as const) {
    const next = reduceLiveSession(state, event);
    assert.equal(next.state, state, description);
    assert.deepEqual(next.effects, [], description);
  }
});

test('S3-5/S3-8 守护 upgraded 仍只更新排队任务', () => {
  const upgrade = { type: 'task.lifecycle', status: 'upgraded', ...TASK, query: PRIMARY } as const;
  const queued = liveTask('queued');
  const updated = reduceLiveSession(queued, upgrade);
  assert.equal(updated.state.tasks[TASK.taskId]?.query, PRIMARY);
  assert.equal(updated.state.tasks[TASK.taskId]?.state, 'queued');
  assert.deepEqual(updated.effects.map(({ type }) => type), ['sync_omni_snapshot']);

  const running = liveTask('running');
  const ignored = reduceLiveSession(running, upgrade);
  assert.equal(ignored.state, running);
  assert.deepEqual(ignored.effects, []);
});

function audio(transcript: string): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    chunks: (async function* () { yield Buffer.from([1, 2]); })(),
  };
}

test('S3-5 Live 单轮扇出的三条查询分别进入快照、取消候选和播报', async (t) => {
  const rows = [
    { targetId: PRIMARY_TARGET, query: PRIMARY, summary: '还书期限延至下周。' },
    { targetId: SIBLING_TARGET, query: SIBLING, summary: '展馆地址在市民广场。' },
    { targetId: THIRD_TARGET, query: THIRD, summary: '末班列车午夜发车。' },
  ];
  const callbacks: { announce: AgentAnnouncer | null } = { announce: null };
  const queries: string[] = [];
  const snapshots: string[] = [];
  const toolOutputs = new Map<string, string>();
  const prompts: string[] = [];
  const reports: BackgroundTaskReport[] = [];
  const inner: AgentProvider = {
    name: 'dsh',
    async reply(query) {
      queries.push(query);
      return {
        text: '',
        speech: '',
        asyncDispatched: true,
        asyncDispatches: rows.map(({ targetId, query: label }) => child(targetId, label)),
      };
    },
    setAnnouncer(handler) { callbacks.announce = handler; },
  };
  let claim = (): AgentAudioAnswer => ({
    ...audio('我来查。'),
    delegateReason: () => 'delegate',
    delegateCallId: () => 'delegate-three',
  });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => claim(),
    discard() {},
    updateDynamicContext(snapshot) { snapshots.push(snapshot); },
    sendFunctionCallOutput(callId, output) { toolOutputs.set(callId, output); },
    canSpeakBackground: () => true,
    enqueueSpeech(prompt, options) {
      if (options?.kind === 'announce') prompts.push(prompt);
      return audio('汇报正文。');
    },
  };
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const host = new LiveOrchestrator({ inner, ledger });
  host.attachAudioLane(lane);
  host.setTaskReporter((report) => { reports.push(report); });
  t.after(() => host.dispose());
  const engine = host.toEngine();
  async function respond(no: number, text: string): Promise<void> {
    for await (const _event of engine.respond({
      no: asTurnNo(no),
      baseCommitSeq: asCommitSeq(0),
      startedAtMs: 0,
      text,
      hasImage: false,
    }, new AbortController().signal)) {
      // 消费完整前台轮，后台的宿主回调由夹具单独发出。
    }
  }

  await respond(1, QUERY);
  await setImmediate();
  assert.deepEqual(queries, [QUERY]);
  const byTarget = targetsInLedger(ledger, rows.map(({ targetId }) => targetId));
  const runningSnapshot = snapshots.at(-1);
  assert.ok(runningSnapshot);

  // 对不存在的任务发出取消调用，回执应列出全部真实候选，三个后台任务继续运行。
  claim = () => ({
    ...audio(''),
    cancelTaskCall: () => ({ callId: 'inspect-candidates', taskIds: ['missing-task'] }),
  });
  await respond(2, '我听着呢');
  const output = toolOutputs.get('inspect-candidates');
  assert.ok(output);
  const { remainingActive } = JSON.parse(output) as {
    remainingActive: Array<{ taskId: string; query: string }>;
  };
  assert.equal(remainingActive.length, rows.length);

  const notify = callbacks.announce;
  assert.ok(notify, 'Live 必须接好宿主的后台播报入口');
  // 乱序完成，核对结果与目标的绑定不会按派发顺序串题。
  const completed = [...rows].reverse();
  for (const [index, { targetId, summary }] of completed.entries()) {
    const ref = byTarget.get(targetId)!;
    notify(summary, undefined, { ...ref, targetId, childId: targetId });
    assert.equal(reports.length, index + 1);
    const report = reports[index]!;
    assert.equal(report.taskId, ref.taskId);
    assert.equal(report.attemptId, ref.attemptId);
    assert.equal(report.summary, summary);
    const { taskId, attemptId, announceId, sourceRefs, query } = report;
    const result = await host.speakBackgroundReport({
      taskId, attemptId, announceId, sourceRefs, query, speech: report.summary,
    }, async (answer) => {
      let spokenBytes = 0;
      for await (const chunk of answer.chunks) spokenBytes += chunk.length;
      return { spokenBytes, interrupted: false, transcript: answer.transcript() ?? '' };
    });
    assert.equal(result, 'spoken');
  }

  assert.equal(prompts.length, rows.length);
  assert.deepEqual(ledger.outbox.listAll().map(({ status }) => status), ['delivered', 'delivered', 'delivered']);
  assert.deepEqual({
    snapshot: rows.map(({ targetId }) => runningSnapshot.split('\n')
      .find((line) => line.startsWith('- 任务 ' + byTarget.get(targetId)?.taskId + ' | '))
      ?.split(' | 查询：')[1]?.split(' | 状态=')[0]),
    candidates: rows.map(({ targetId }) => remainingActive
      .find(({ taskId }) => taskId === byTarget.get(targetId)?.taskId)?.query),
    reports: reports.map(({ query }) => query),
    prompts: prompts.map((prompt) => prompt.split('\n').filter((line) => /^(哥要办的事|结果)：/u.test(line))),
  }, {
    snapshot: rows.map(({ query }) => query),
    candidates: rows.map(({ query }) => query),
    reports: completed.map(({ query }) => query),
    prompts: completed.map(({ query, summary }) => ['哥要办的事：' + query, '结果：' + summary]),
  });
});

test('S3-7 非续播提示只播本条结果，禁止跨题复读和补答', () => {
  const summary = '档案馆周四开放。';
  const prompt = buildLiveReportPrompt({ query: PRIMARY, summary });
  assert.equal(buildLiveReportPrompt({ query: PRIMARY, summary, resumeLeadIn: false }), prompt);
  const instructions = prompt.split('\n').filter((line) => !/^(哥要办的事|结果)：/u.test(line)).join('\n');
  assert.ok(prompt.includes('结果：' + summary));
  assert.match(instructions, /(?:只|仅)[^。；\n]*(?:(?:播报|汇报|说|读)[^。；\n]*结果|结果[^。；\n]*(?:播报|汇报|说|读))/u);
  assert.match(instructions, /(?:严禁|禁止|不要|不得|不许)[^。；\n]*(?:重复|重说|复读)[^。；\n]*(?:其他|别的|已播)[^。；\n]*(?:问题|答案|结果)/u);
  assert.match(instructions, /(?:严禁|禁止|不要|不得|不许)[^。；\n]*(?:(?:顺带|补答|补充)[^。；\n]*(?:其他|别的)(?:问题|答案)|(?:其他|别的)(?:问题|答案)[^。；\n]*(?:补答|补充|没查到|未查到))/u);
  assert.match(instructions, /(?:严禁|禁止|不要|不得|不许)[^。；\n]*(?:没查到|未查到|查不到)/u);
});

test('S3-8 守护续播提示保留接着刚才说及已听内容的边界', () => {
  const input = { query: PRIMARY, summary: '借阅结果的完整正文。', resumeLeadIn: true };
  assert.deepEqual(buildLiveReportPrompt(input).split('\n'), [
    '先用「接着刚才说」自然开头，用一两句口语以' + PERSONA_NAME + '的身份把下面还没说完的剩余内容接着告诉哥。',
    '只说下面列出的剩余内容，不要重复刚才已经说过的部分，不要调用任何工具，也不要把这段提示再念一遍。',
    '哥要办的事：' + PRIMARY,
    '剩余内容：' + input.summary,
  ]);
  assert.deepEqual(buildLiveReportPrompt({ ...input, alreadyHeard: '借阅结果' }).split('\n'), [
    '先用「接着刚才说」自然开头，用简洁口语以' + PERSONA_NAME + '的身份把下面还没说完的内容接着告诉哥。',
    '下面「已经听过」的部分绝对不要重复，只说「完整待汇报内容」里还没讲到的剩余部分，不要调用任何工具，也不要把这段提示再念一遍。',
    '哥要办的事：' + PRIMARY,
    '已经听过（禁止重说）：借阅结果',
    '完整待汇报内容：' + input.summary,
  ]);
});
