import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { VoiceAgent as DshVoiceAgent } from '../src/agent.ts';
import {
  BackgroundTaskBus,
  HANDED_OFF_JOB_PROGRESS_STAGE,
  HANDED_OFF_PROGRESS_STAGE,
  type BackgroundTaskProgressEvent,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { EngineEvent } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { FrontedAgent } from '../src/fronted-agent.ts';
import { buildLiveProgressPrompt } from '../src/persona.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import { hasEntityQuery } from '../src/pipelines/entity-divergence.ts';
import { decideLiveTurn, LiveOrchestrator, type LiveTurnFacts } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import type { AgentAudioAnswer, AnnounceMeta, BackgroundTaskReport } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { stageFromSubagentEvent, type HostProgressEvent, type JsonRpcNotice } from '../src/session/types.ts';
import { isActionRequest, isProgressInquiry, looksMemorable, routeTurn, type RouteContext } from '../src/turn-router.ts';

const ELAPSED_TIME = /已耗时|倒计时|\d+\s*秒/u;

test('T1 工具名映射到各自阶段', async (t) => {
  const categories = [
    ['搜索资料', ['search', 'fetch', 'web', 'curl', 'http', 'browse', 'weather', 'bangumi', 'mcp__catalog__search']],
    ['查阅资料', ['read', 'read_file', 'view_file', 'grep', 'ripgrep', 'glob', 'find', 'ls', 'list_dir']],
    ['修改文件', ['write', 'write_file', 'edit', 'edit_file', 'patch', 'apply_patch']],
    ['运行命令', ['bash', 'pwsh', 'shell', 'exec', 'run_command', 'terminal']],
    ['协调子任务', ['subagent', 'subagent_fork', 'send_message']],
    ['查询工具', ['mcp__catalog__lookup']],
    ['调用工具', ['custom_lookup']],
  ] as const;
  for (const [stage, names] of categories) {
    await t.test(stage, () => {
      for (const name of names) {
        assert.deepEqual(stageFromSubagentEvent('tool/call', { name }), { stage, toolName: name }, name);
      }
    });
  }
  await t.test('兼容三个字段并按顺序取值', () => {
    assert.equal(stageFromSubagentEvent('tool/call', { name: 'FETCH', tool: 'read', toolName: 'bash' })?.stage, '搜索资料');
    assert.equal(stageFromSubagentEvent('tool/call', { name: null, tool: 'Read_File', toolName: 'bash' })?.stage, '查阅资料');
    assert.equal(stageFromSubagentEvent('tool/call', { toolName: 'Apply_Patch' })?.stage, '修改文件');
    assert.equal(stageFromSubagentEvent('tool/call', { name: 'MCP__catalog__lookup' })?.stage, '查询工具');
  });
});

test('T1 首步有阶段，后续步骤与无效输入无阶段', async (t) => {
  await t.test('首步与缺省编号', () => {
    for (const data of [{ step: 1 }, {}, undefined]) {
      assert.deepEqual(stageFromSubagentEvent('step/start', data), { stage: '开始分析' });
    }
  });
  await t.test('忽略后续步骤、无关事件和异常字段', () => {
    for (const step of [2, 8, 0, '1', null, NaN]) {
      assert.equal(stageFromSubagentEvent('step/start', { step }), null, `step=${step}`);
    }
    for (const type of ['tool/result', 'step/end', 'assistant/message', 'turn/start', '']) {
      assert.equal(stageFromSubagentEvent(type, { name: 'search' }), null, type);
    }
    for (const data of [undefined, {}, { name: '' }, { name: '  ' }, { name: 7 }, { tool: [] }, { toolName: {} }]) {
      assert.equal(stageFromSubagentEvent('tool/call', data), null, JSON.stringify(data));
    }
    assert.equal(stageFromSubagentEvent('tool/call', null as unknown as undefined), null);
  });
});

const PARENT = 's2-parent';
const CHILD = 's2-child';

function sessionWithNotices(t: TestContext) {
  const session = new DshSession({
    mode: 'sdk', workDir: process.cwd(), sessionFile: join(tmpdir(), `slice-s2-${randomUUID()}.json`),
  });
  // SDK 解帧后的通知边界，生命周期与事件归属由真实会话处理。
  const ingress = session as unknown as { openSessionId: string | null; handleLine(note: JsonRpcNotice): void };
  function openParent() {
    ingress.openSessionId = PARENT;
  }
  openParent();
  t.after(() => session.stop());

  function lifecycle(method: 'subagent.started' | 'subagent.finished', childId = CHILD, parentId = PARENT) {
    ingress.handleLine({ method, params: { parentSessionId: parentId, childSessionId: childId } });
  }

  function event(sessionId: string, type: string, data: Record<string, unknown>) {
    ingress.handleLine({ method: 'session.event', params: { sessionId, event: { type, data } } });
  }

  return { session, lifecycle, event, openParent };
}

test('T2 子会话进度按活跃身份过滤，按阶段连续去重，重启可重报', (t) => {
  const { session, lifecycle, event, openParent } = sessionWithNotices(t);
  const seen: HostProgressEvent[] = [];
  const capture = (progress: HostProgressEvent) => { seen.push(progress); };
  session.onNativeProgress = capture;
  event(CHILD, 'tool/call', { name: 'search' });
  event(PARENT, 'step/start', { step: 1 });
  lifecycle('subagent.started', 'foreign-child', 'foreign-parent');
  event('foreign-child', 'tool/call', { name: 'search' });
  assert.deepEqual(seen, []);

  lifecycle('subagent.started');
  event(CHILD, 'step/start', { step: 1 });
  event(CHILD, 'tool/call', { name: 'search' });
  event(CHILD, 'tool/call', { name: 'fetch' });
  event(CHILD, 'step/start', { step: 2 });
  event(CHILD, 'tool/result', { name: 'search' });
  event(PARENT, 'tool/call', { name: 'bash' });
  event('never-registered', 'tool/call', { name: 'bash' });
  lifecycle('subagent.started', 'second-child');
  event('second-child', 'tool/call', { name: 'search' });
  event(CHILD, 'tool/call', { name: 'read_file' });
  event(CHILD, 'tool/call', { name: 'search' });
  const search = { targetId: CHILD, stage: '搜索资料', toolName: 'search' };
  const firstRun = [
    { targetId: CHILD, stage: '开始分析' },
    search,
    { ...search, targetId: 'second-child' },
    { targetId: CHILD, stage: '查阅资料', toolName: 'read_file' },
    search,
  ];
  assert.deepEqual(seen, firstRun);

  lifecycle('subagent.finished');
  event(CHILD, 'tool/call', { name: 'bash' });
  assert.deepEqual(seen, firstRun);
  lifecycle('subagent.started');
  event(CHILD, 'tool/call', { name: 'search' });
  assert.deepEqual(seen, [...firstRun, search]);

  for (const [index, reset] of (['stop', 'reset'] as const).entries()) {
    session[reset]();
    assert.equal(session.isChildBusy(CHILD), false, reset);
    openParent();
    session.onNativeProgress = capture;
    lifecycle('subagent.started');
    event(CHILD, 'tool/call', { name: 'search' });
    assert.equal(seen.length, firstRun.length + 2 + index, reset);
    assert.deepEqual(seen.at(-1), search, reset);
  }
});

test('T2 宿主代理与两种包装器透传注册和显式解绑', async (t) => {
  for (const kind of ['DshVoiceAgent', 'FrontedAgent', 'CascadeAgent'] as const) {
    await t.test(kind, (t) => {
      const { session, lifecycle, event } = sessionWithNotices(t);
      const dsh = new DshVoiceAgent(session);
      t.after(() => dsh.dispose());
      const forwarded = t.mock.method(dsh, 'setNativeProgressHandler');
      const agent = kind === 'FrontedAgent' ? new FrontedAgent({ inner: dsh })
        : kind === 'CascadeAgent' ? new CascadeAgent({ inner: dsh }) : dsh;
      const seen = t.mock.fn<(event: HostProgressEvent) => void>();
      agent.setNativeProgressHandler(seen);
      assert.equal(forwarded.mock.callCount(), 1);
      assert.equal(forwarded.mock.calls[0]?.arguments[0], seen);
      lifecycle('subagent.started');
      event(CHILD, 'tool/call', { name: 'bash' });
      assert.deepEqual(seen.mock.calls.map((call) => call.arguments), [
        [{ targetId: CHILD, stage: '运行命令', toolName: 'bash' }],
      ]);
      agent.setNativeProgressHandler(null);
      assert.equal(forwarded.mock.callCount(), 2);
      assert.deepEqual(forwarded.mock.calls[1]?.arguments, [null]);
      assert.equal(session.onNativeProgress, null);
      event(CHILD, 'tool/call', { name: 'search' });
      assert.equal(seen.mock.callCount(), 1);
    });
  }
});

test('T2 宿主代理 dispose 清空进度出口，关闭后无法重新注册', (t) => {
  const { session } = sessionWithNotices(t);
  const dsh = new DshVoiceAgent(session);
  const handler = t.mock.fn<(event: HostProgressEvent) => void>();
  session.onNativeProgress = handler;
  dsh.dispose();
  assert.equal(session.onNativeProgress, null);
  dsh.setNativeProgressHandler(handler);
  assert.equal(session.onNativeProgress, null);
});

function progressBus(t: TestContext) {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => 1_000 });
  const onProgress = t.mock.fn<(event: BackgroundTaskProgressEvent) => void>();
  const onReport = t.mock.fn<(report: BackgroundTaskReport) => void>();
  const execute = t.mock.fn(async () => ({ text: 'unexpected', speech: 'unexpected' }));
  const bus = new BackgroundTaskBus({ ledger, runner: { execute }, onProgress, onReport });
  t.after(() => bus.dispose());
  function handoff(query: string, targetId = CHILD) {
    const handle = bus.adoptDispatched({ source: 'tool_call', query }, {
      asyncKind: 'job', asyncTargetId: targetId,
    });
    assert.notEqual(handle.accepted, false);
    assert.equal(handle.state(), 'running');
    assert.ok(handle.attemptId);
    return handle;
  }
  return { bus, ledger, onProgress, onReport, execute, handoff };
}

test('T3 唯一已移交任务只发送进度，持久账与执行相位维持原样', (t) => {
  const { bus, ledger, onProgress, onReport, execute, handoff } = progressBus(t);
  const handle = handoff('核对资料');
  const before = ledger.get(handle.taskId);
  assert.equal(before?.attempts[0]?.state, 'running');
  assert.equal(before.attempts[0]?.binding?.asyncTargetId, CHILD);
  const seq = ledger.ledgerSeq;

  assert.equal(bus.reportNativeProgress({ targetId: CHILD, stage: '搜索资料', toolName: 'web_search' }), true);
  assert.deepEqual(onProgress.mock.calls.map((call) => call.arguments), [
    [{ taskId: handle.taskId, attemptId: handle.attemptId, stage: HANDED_OFF_JOB_PROGRESS_STAGE }],
    [{ taskId: handle.taskId, attemptId: handle.attemptId, stage: '搜索资料', toolName: 'web_search' }],
  ]);
  assert.equal(ledger.ledgerSeq, seq);
  assert.deepEqual(ledger.get(handle.taskId), before);
  assert.equal(handle.state(), 'running');
  assert.equal(onReport.mock.callCount(), 0);
  assert.equal(execute.mock.callCount(), 0);
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('T3 仅账本中的活跃子代理可按 childId 或 asyncTargetId 汇聚', (t) => {
  const { bus, ledger, onProgress } = progressBus(t);
  const ref = ledger.create({ source: 'tool_call', query: '核对资料', silent: false });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent', delegated: true, asyncTargetId: 'host-target', childId: CHILD,
    parentSessionId: PARENT, dshSessionId: PARENT,
  });
  const seq = ledger.ledgerSeq;
  for (const targetId of [CHILD, 'host-target']) {
    assert.equal(bus.reportNativeProgress({ targetId, stage: '查阅资料' }), true, targetId);
  }
  assert.deepEqual(onProgress.mock.calls.map((call) => call.arguments[0]), [
    { ...ref, stage: '查阅资料' }, { ...ref, stage: '查阅资料' },
  ]);
  assert.equal(ledger.ledgerSeq, seq);
  assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'running');
});

test('T3 未知、歧义、终态及释放后的目标均不写账也不发进度', (t) => {
  const { bus, ledger, onProgress, onReport, handoff } = progressBus(t);
  const first = handoff('第一个查询');
  const second = handoff('第二个查询');
  const finished = handoff('已完成的查询', 'finished-target');
  const late = handoff('仍在等待的查询', 'late-target');
  bus.ingestExternalAnnouncement('已完成核对。', undefined, undefined, 'finished-target');
  assert.equal(finished.state(), 'completed');
  assert.equal(onReport.mock.callCount(), 1);
  const before = ledger.list();
  const seq = ledger.ledgerSeq;
  const outbox = ledger.outbox.listAll();
  const initialProgressCount = onProgress.mock.callCount();
  assert.equal(initialProgressCount, 4);

  for (const targetId of ['unknown-target', CHILD, 'finished-target']) {
    assert.equal(bus.reportNativeProgress({ targetId, stage: '搜索资料' }), false, targetId);
  }
  assert.equal(first.state(), 'running');
  assert.equal(second.state(), 'running');
  assert.equal(late.state(), 'running');
  bus.dispose();
  assert.equal(bus.reportNativeProgress({ targetId: 'late-target', stage: '搜索资料' }), false);
  assert.equal(onProgress.mock.callCount(), initialProgressCount);
  assert.equal(onReport.mock.callCount(), 1);
  assert.equal(ledger.ledgerSeq, seq);
  assert.deepEqual(ledger.list(), before);
  assert.deepEqual(ledger.outbox.listAll(), outbox);
});

test('T4 中间播报清洗为阶段词，可按目标或任务 ID 归属，且不能结算', (t) => {
  const { bus, ledger, onProgress, onReport, handoff } = progressBus(t);
  const { taskId, attemptId, state } = handoff('整理展览目录');
  const progressMeta = { sourceKind: 'agent-message', isProgress: true } satisfies AnnounceMeta;
  const seq = ledger.ledgerSeq;
  const before = ledger.list();
  bus.ingestExternalAnnouncement(
    '  【TASK_RESULT】\r\n  正在   复核\t展览目录中的作品来源和时间并核对展馆提供的清单与附件  ',
    undefined, undefined, CHILD, { ...progressMeta, targetId: CHILD },
  );
  bus.ingestExternalAnnouncement('  核对\n\t附录  ', undefined, undefined, undefined, { ...progressMeta, taskId });
  bus.ingestExternalAnnouncement('核对清单', undefined, undefined, CHILD, progressMeta);
  bus.ingestExternalAnnouncement('【TASK_RESULT】\n\t', undefined, undefined, CHILD, progressMeta);

  assert.equal(ledger.ledgerSeq, seq);
  assert.deepEqual(ledger.list(), before);
  assert.equal(state(), 'running');
  assert.equal(onReport.mock.callCount(), 0);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.equal(onProgress.mock.callCount(), 4);
  assert.deepEqual(onProgress.mock.calls[0]?.arguments[0], {
    taskId, attemptId, stage: HANDED_OFF_JOB_PROGRESS_STAGE,
  });
  const announcementCalls = onProgress.mock.calls.slice(1);
  const first = announcementCalls[0]?.arguments[0];
  assert.ok(first);
  assert.deepEqual({ taskId: first.taskId, attemptId: first.attemptId }, { taskId, attemptId });
  assert.match(first.stage, /^正在 复核 展览目录中的作品来源和时间并/u);
  assert.doesNotMatch(first.stage, /TASK_RESULT|[\r\n\t]| {2}/u);
  assert.ok([...first.stage].length <= 24, first.stage);
  assert.deepEqual(announcementCalls[1]?.arguments[0], { taskId, attemptId, stage: '核对 附录' });
  assert.deepEqual(announcementCalls[2]?.arguments[0], { taskId, attemptId, stage: '核对清单' });
});

const TASK = { taskId: 's2-task', attemptId: 's2-attempt-1' } as const;
const QUERY = '整理展览目录';
const QUEUED = { type: 'task.lifecycle', status: 'queued', source: 'tool_call', query: QUERY, ...TASK } as const;
const RUNNING = { type: 'task.lifecycle', status: 'running', ...TASK } as const;
const PROGRESS = { type: 'task.progress_updated', ...TASK, stage: '搜索资料' } as const;
const REPORT = { ...TASK, source: 'tool_call', query: QUERY, summary: '目录已整理。' } as const;

function task(state: LiveSessionState) {
  const record = state.tasks[TASK.taskId];
  assert.ok(record);
  return record;
}

function assertNoChange(state: LiveSessionState, event: LiveSessionEvent) {
  const result = reduceLiveSession(state, event);
  assert.strictEqual(result.state, state, JSON.stringify(event));
  assert.equal(result.state.seq, state.seq);
  assert.deepEqual(result.effects, []);
}

test('T5 startedAt 归当前 attempt，升级、执行、进度及终态保留原时刻', async (t) => {
  const queued = reduceLiveSession(initialLiveSessionState(), { ...QUEUED, startedAt: 0 }).state;
  assert.equal(task(queued).startedAt, 0);
  const upgraded = reduceLiveSession(queued, {
    ...QUEUED, status: 'upgraded', query: '整理详细展览目录', startedAt: 1_000,
  }).state;
  assert.equal(task(upgraded).query, '整理详细展览目录');
  assert.equal(task(upgraded).startedAt, 0);
  const running = reduceLiveSession(upgraded, { ...RUNNING, startedAt: 2_000 }).state;
  assert.equal(task(running).state, 'running');
  assert.equal(task(running).startedAt, 0);
  const progressed = reduceLiveSession(running, PROGRESS).state;
  assert.equal(task(progressed).progressStage, '搜索资料');
  assert.equal(task(progressed).startedAt, 0);

  const terminals = [
    ['completed', { type: 'task.completed', report: REPORT }],
    ['failed', { type: 'task.failed', report: { ...REPORT, summary: '附件读取失败。' } }],
    ['cancelled', { type: 'task.cancelled_all' }],
  ] as const satisfies readonly (readonly [string, LiveSessionEvent])[];
  for (const [status, event] of terminals) {
    await t.test(status, () => {
      const terminal = reduceLiveSession(progressed, event).state;
      assert.equal(task(terminal).state, status);
      assert.equal(task(terminal).startedAt, 0);
      assert.equal(task(terminal).progressStage, undefined);
      assert.doesNotMatch(terminal.lastSnapshot, /当前阶段|搜索资料/u);
      assertNoChange(terminal, { ...PROGRESS, stage: '修改文件' });
      assertNoChange(terminal, { ...QUEUED, startedAt: 3_000 });
      const retried = reduceLiveSession(terminal, {
        ...QUEUED, attemptId: 's2-attempt-2', startedAt: 4_000,
      }).state;
      assert.deepEqual(
        [task(retried).state, task(retried).attemptId, task(retried).startedAt, task(retried).progressStage],
        ['queued', 's2-attempt-2', 4_000, undefined],
      );
      assertNoChange(retried, PROGRESS);
    });
  }
});

function assertRunningSnapshot(snapshot: string, taskId: string, query: string, stage?: string): void {
  assert.ok(snapshot.length > 0, '快照不应为空');
  assert.ok(snapshot.includes(taskId), snapshot);
  assert.ok(snapshot.includes(query), snapshot);
  assert.match(snapshot, /\brunning\b/u);
  if (stage === undefined) assert.doesNotMatch(snapshot, /当前阶段/u);
  else assert.ok(snapshot.includes(stage), snapshot);
}

test('T5 归约阶段时不读时钟、不改入参，只有阶段变化才刷新单槽', (t) => {
  const running = reduceLiveSession(initialLiveSessionState(), { ...RUNNING, query: QUERY, startedAt: 21_000 }).state;
  const initialSnapshot = projectOmniSnapshot(running);
  assertRunningSnapshot(initialSnapshot, TASK.taskId, QUERY);
  const original = Object.freeze(task(running));
  Object.freeze(running.tasks);
  Object.freeze(running.taskOrder);
  Object.freeze(running);
  const event = Object.freeze({ ...PROGRESS, stage: '  搜索\n\t资料  ' });
  const wallClock = t.mock.method(Date, 'now', () => { throw new Error('归约器读取了墙钟'); });
  let first: ReturnType<typeof reduceLiveSession>;
  try {
    first = reduceLiveSession(running, event);
    assert.deepEqual(reduceLiveSession(running, event), first);
  } finally {
    wallClock.mock.restore();
  }
  const firstSnapshot = first.state.lastSnapshot;
  assert.equal(first.state.seq, running.seq + 1);
  assert.equal(task(first.state).progressStage, '搜索 资料');
  assert.equal(task(first.state).startedAt, 21_000);
  assert.equal(original.progressStage, undefined);
  assert.equal(running.lastSnapshot, initialSnapshot);
  assert.notEqual(firstSnapshot, initialSnapshot);
  assertRunningSnapshot(firstSnapshot, TASK.taskId, QUERY, '搜索 资料');
  assert.deepEqual(first.effects, [{ type: 'sync_omni_snapshot', snapshot: firstSnapshot }]);
  assertNoChange(first.state, { ...PROGRESS, stage: '搜索 资料' });
  assertNoChange(first.state, event);

  const second = reduceLiveSession(first.state, { ...PROGRESS, stage: '修改文件' });
  const secondSnapshot = second.state.lastSnapshot;
  assert.equal(second.state.seq, first.state.seq + 1);
  assert.equal(task(second.state).progressStage, '修改文件');
  assertRunningSnapshot(secondSnapshot, TASK.taskId, QUERY, '修改文件');
  assert.deepEqual(second.effects, [{ type: 'sync_omni_snapshot', snapshot: secondSnapshot }]);
  assert.doesNotMatch(second.state.lastSnapshot, ELAPSED_TIME);
  const long = reduceLiveSession(second.state, { ...PROGRESS, stage: `核对\n${'附录条目'.repeat(12)}` });
  const trimmed = task(long.state).progressStage;
  assert.ok(trimmed);
  assert.match(trimmed, /^核对 附录条目/u);
  assert.doesNotMatch(trimmed, /[\r\n]/u);
  const normalizedInput = `核对 ${'附录条目'.repeat(12)}`;
  assert.equal(normalizedInput.startsWith(trimmed), true);
  assert.ok([...trimmed].length < [...normalizedInput].length, trimmed);
});

test('T5 空阶段、未知任务、过期或畸形身份和静默任务都是严格 no-op', () => {
  const running = reduceLiveSession(initialLiveSessionState(), RUNNING).state;
  for (const event of [
    { ...PROGRESS, stage: '' },
    { ...PROGRESS, stage: ' \n\t ' },
    { ...PROGRESS, taskId: 'missing' },
    { ...PROGRESS, taskId: '' },
    { ...PROGRESS, attemptId: 'stale-attempt' },
    { ...PROGRESS, attemptId: ' ' },
  ]) {
    assertNoChange(running, event);
  }
  const silent = reduceLiveSession(initialLiveSessionState(), {
    ...RUNNING, source: 'memory_silent', silent: true,
  }).state;
  assert.equal(task(silent).state, 'running');
  assert.equal(silent.lastSnapshot, '');
  assertNoChange(silent, PROGRESS);
});

test('T6 只识别短的明确进度问句及带指代的进度问句', async (t) => {
  const boundary = '刚才那个核对清单和整理资料的后台任务到哪一步了？';
  assert.equal([...boundary].length, 24);
  for (const text of [
    '查好了吗', '查好没', '查到了吗', '还在跑吗', '进度怎么样', '还要多久',
    '刚才那个好了吗', '那个任务怎么样了', '刚才查的那个到哪一步了', '后台任务有结果了吗',
    '刚才帮我查的那个好了吗', '  查好了吗？  ', `  ${boundary}  `,
  ]) {
    await t.test(text, () => assert.equal(isProgressInquiry(text), true));
  }
});

test('T6 泛问、停控、实时核查和新动作均留在原路径', () => {
  const long = '刚才那个核对清单和整理资料的后台任务现在到哪一步了？';
  assert.ok([...long].length > 24);
  for (const text of [
    '', '饭好了吗', '你心情好了吗', '电影怎么样了', '展开讲讲', '麻烦你了', '你查吧',
    '先停一下', '别查了', '进度怎么样，现在几点了', '进度怎么样，明天天气如何',
    '进度怎么样，今天股价多少', '进度怎么样，今天有什么新闻',
    '进度怎么样，改一下收货地址', '进度怎么样，把那个订单取消掉',
    '你听错了，那个任务还在跑吗', '用工具看看那个任务有结果没',
    '你不是有工具调用能力吗？你去看看那个任务还在跑没有？',
    '帮我查一下明天天气', '查好了吗，帮我查一下资料', '查好了吗，再查一次',
    '我昨天查好了', long,
  ]) {
    assert.equal(isProgressInquiry(text), false, text);
  }
});

const ACTION_PROGRESS = '那个帮我查的任务还在跑吗';
const ENTITY_PROGRESS = '你知道星露谷任务还在跑吗';

test('T7 活跃进度询问越过动作和 dsh 承接规则，依车道可用性路由', () => {
  const ctx = { live: 'ready', cascade: true, dshAwaiting: false, lastLane: 'dsh' } satisfies RouteContext;
  const active = { ...ctx, hasActiveReportable: true };
  assert.deepEqual(routeTurn('查好了吗', active), { lane: 'live', why: 'progress-inquiry' });
  for (const live of ['off', 'down'] as const) {
    assert.deepEqual(routeTurn('查好了吗', { ...active, live }), { lane: 'cascade', why: 'progress-inquiry' });
    assert.equal(routeTurn('查好了吗', { ...active, live, cascade: false }).lane, 'dsh');
  }
  assert.equal(isActionRequest(ACTION_PROGRESS), true);
  assert.deepEqual(routeTurn(ACTION_PROGRESS, active), { lane: 'live', why: 'progress-inquiry' });
});

test('T7 没有活跃任务或属于普通承接时，继续走 stick-to-dsh', () => {
  const ctx = { live: 'ready', cascade: true, dshAwaiting: false, lastLane: 'dsh' } satisfies RouteContext;
  const stick = { lane: 'dsh', why: 'stick-to-dsh' };
  assert.deepEqual(routeTurn('查好了吗', ctx), stick);
  assert.deepEqual(routeTurn('查好了吗', { ...ctx, hasActiveReportable: false }), stick);
  for (const text of ['麻烦你了', '展开讲讲']) {
    assert.deepEqual(routeTurn(text, { ...ctx, hasActiveReportable: true }), stick);
  }
});

const LIVE_FACTS = {
  text: '查好了吗', hasImage: false, cancelActive: false, photoHandOff: true,
  laneCanAnswer: true, willServe: true, canTryText: false,
} satisfies LiveTurnFacts;

test('T8 进度分支覆盖动作、补参、实体守卫及 ASR 确认', async (t) => {
  assert.equal(isActionRequest(ACTION_PROGRESS), true);
  assert.equal(hasEntityQuery(ENTITY_PROGRESS), true);
  const cases = [
    ['普通进度问句', {}, 'live_direct'],
    ['动作请求', { text: ACTION_PROGRESS }, 'live_with_bg_guard'],
    ['后台等补参', { awaitingBackendReply: true }, 'live_with_bg_guard'],
    ['后台待播追问', { pendingBackendQuestion: true }, 'live_with_bg_guard'],
    ['未核实实体', { text: ENTITY_PROGRESS }, 'live_with_bg_guard'],
    ['ASR 分歧', { hasAsrDivergence: true }, 'confirm_asr'],
    ['健康的文本车道', { willServe: false, canTryText: true }, 'live_direct'],
  ] as const satisfies readonly (readonly [string, Partial<LiveTurnFacts>, string])[];
  for (const [name, overrides, originalDecision] of cases) {
    await t.test(name, () => {
      const facts = { ...LIVE_FACTS, ...overrides };
      assert.equal(decideLiveTurn(facts), originalDecision);
      assert.equal(decideLiveTurn({ ...facts, hasActiveReportable: false }), originalDecision);
      assert.equal(decideLiveTurn({ ...facts, hasActiveReportable: true }), 'progress_inquiry');
    });
  }
});

test('T8 取消、暂停、识图和钟点仍优先，无可用车道回落 dsh', () => {
  const active = { ...LIVE_FACTS, hasActiveReportable: true };
  assert.equal(decideLiveTurn({ ...active, cancelActive: true }), 'cancel_bg');
  assert.equal(decideLiveTurn({ ...active, pauseRequest: true }), 'pause_hold');
  assert.equal(decideLiveTurn({ ...active, hasImage: true }), 'photo_delegate');
  assert.equal(decideLiveTurn({ ...active, text: '查好了吗，现在几点了' }), 'clock_override');
  assert.equal(decideLiveTurn({ ...active, laneCanAnswer: false, willServe: false }), 'fallback_dsh');
});

test('T9 口播提示用传入的时刻与真实阶段构建，返回含事实的非空提示', () => {
  const userText = '查好了吗？';
  const known = buildLiveProgressPrompt({
    userText, nowMs: 42_000, tasks: [{ query: QUERY, state: 'running', startedAt: 30_000, progressStage: '查阅资料' }],
  });
  assert.ok(known.length > 0);
  assert.ok(known.includes(userText));
  assert.ok(known.includes(QUERY));
  assert.match(known, /已耗时约\s*12\s*秒/u);
  assert.ok(known.includes('查阅资料'));
  assert.match(known, /(?:严禁|禁止|不得|不要|不能|不许|别)[^。！？\n]*(?:编造|瞎编|胡编|虚构|猜)/u);

  for (const startedAt of [undefined, 43_000]) {
    const unknown = buildLiveProgressPrompt({ userText, nowMs: 42_000, tasks: [{ query: QUERY, state: 'running', startedAt }] });
    assert.ok(unknown.length > 0);
    assert.ok(unknown.includes(QUERY));
    assert.doesNotMatch(unknown, ELAPSED_TIME);
    assert.doesNotMatch(unknown, /当前阶段：/u);
    assert.match(unknown, /(?:严禁|禁止|不得|不要|不能|不许|别)[^。！？\n]*(?:编造|瞎编|胡编|虚构|猜)/u);
  }
});

test('T10 宿主阶段和耗时经 Omni 回答，原任务继续完成并报告', async (t) => {
  const { session, event, lifecycle } = sessionWithNotices(t);
  const dsh = new DshVoiceAgent(session);
  t.after(() => dsh.dispose());
  t.mock.getter(session, 'currentSessionId', () => PARENT);
  const query = '查一下展览目录';
  const asks = t.mock.method(session, 'ask', async (prompt: string) => {
    if (!prompt.endsWith(`\n${query}`)) {
      return { text: '意外的宿主请求。', sessionId: PARENT, usage: null, durationMs: 0, resumed: true };
    }
    lifecycle('subagent.started');
    return {
      text: '[ASYNC]', sessionId: PARENT, usage: null, durationMs: 0, resumed: true,
      asyncTargetId: CHILD, asyncChildId: CHILD, asyncParentSessionId: PARENT,
      asyncKind: 'continuable_subagent' as const,
    };
  });
  let nowMs = 60_000;
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => nowMs });
  const host = new LiveOrchestrator({ inner: dsh, ledger, now: () => nowMs });
  t.after(() => host.dispose());
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => { reports.push(report); });

  const speculativePcm = Buffer.from([1, 2]);
  const progressPcm = Buffer.from([3, 4]);
  const spoken = '这件事还在处理。';
  function answer(pcm: Buffer, text: string): AgentAudioAnswer {
    return { sampleRate: 24_000, chunks: (async function* () { yield pcm; })(), transcript: () => text };
  }
  const claim = t.mock.fn((): AgentAudioAnswer => {
    if (claim.mock.callCount() !== 0) return answer(speculativePcm, '推测音频');
    return { ...answer(speculativePcm, '好，我查查。'), delegateReason: () => 'delegate', delegateText: () => query };
  });
  const laneCalls: string[] = [];
  const enqueueSpeech = t.mock.fn<NonNullable<LiveAudioLane['enqueueSpeech']>>(() => {
    laneCalls.push('speak');
    return answer(progressPcm, spoken);
  });
  const snapshots: string[] = [];
  const lane: LiveAudioLane = {
    willServe: () => true, claim, enqueueSpeech,
    discard() { laneCalls.push('discard'); },
    updateDynamicContext(snapshot) { snapshots.push(snapshot); },
  };
  host.attachAudioLane(lane);
  const engine = host.toEngine();
  async function respond(no: number, text: string) {
    const events: EngineEvent[] = [];
    for await (const event of engine.respond({
      text, no: asTurnNo(no), baseCommitSeq: asCommitSeq(0), startedAtMs: nowMs, hasImage: false,
    }, new AbortController().signal)) events.push(event);
    await setImmediate();
    return events;
  }

  await respond(1, query);
  const [original] = ledger.list();
  assert.ok(original);
  assert.equal(original.attempts[0]?.state, 'running');
  assert.equal(original.attempts[0]?.binding?.childId, CHILD);
  assertRunningSnapshot(snapshots.at(-1) ?? '', original.taskId, query, HANDED_OFF_PROGRESS_STAGE);
  const seq = ledger.ledgerSeq;
  const askStart = enqueueSpeech.mock.callCount();
  laneCalls.length = 0;

  nowMs = 65_000;
  const noStage = await respond(2, '查好了吗？');

  const beforeProgress = snapshots.length;
  event(CHILD, 'tool/call', { name: 'search' });
  await setImmediate();
  const afterSearch = snapshots.length;
  nowMs = 69_000;
  event(CHILD, 'tool/call', { name: 'fetch' });
  await setImmediate();
  const afterDuplicate = snapshots.length;
  nowMs = 72_000;
  event(CHILD, 'tool/call', { name: 'read_file' });
  await setImmediate();
  const afterRead = snapshots.length;
  const withStage = await respond(3, '刚才那个任务怎么样了？');
  const memoryShaped = '我在等的那个任务进度';
  assert.equal(looksMemorable(memoryShaped), true);
  const withoutMemoryDispatch = await respond(4, memoryShaped);

  const duringInquiry = {
    seq: ledger.ledgerSeq, tasks: ledger.list(), asks: asks.mock.callCount(),
    reports: reports.length, announcements: ledger.outbox.listAll(),
  };

  lifecycle('subagent.finished');
  const conclusion = '展览目录已核对，共三十件作品。';
  assert.ok(session.onAnnounce);
  session.onAnnounce([
    '【TASK_RESULT】', `taskId=${original.taskId}`, `attemptId=${original.activeAttemptId}`,
    `childId=${CHILD}`, `body=${conclusion}`,
  ].join('\n'), { targetId: CHILD, kind: 'continuable_subagent', sourceKind: 'agent-message' });
  await setImmediate();

  assert.equal(ledger.get(original.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(reports.length, 1);
  const report = reports[0];
  assert.ok(report);
  assert.equal(report.taskId, original.taskId);
  assert.equal(report.attemptId, original.activeAttemptId);
  assert.equal(report.query, query);
  assert.equal(report.summary, conclusion);
  const finalSnapshot = snapshots.at(-1) ?? '';
  assert.ok(finalSnapshot.includes(original.taskId), finalSnapshot);
  assert.ok(finalSnapshot.includes(query), finalSnapshot);
  assert.ok(finalSnapshot.includes('completed'), finalSnapshot);
  assert.ok(finalSnapshot.includes(conclusion));
  assert.doesNotMatch(finalSnapshot, /当前阶段/u);

  assert.deepEqual(duringInquiry, { seq, tasks: [original], asks: 1, reports: 0, announcements: [] });
  assert.match(asks.mock.calls[0]?.arguments[0] ?? '', /查一下展览目录$/u);
  assert.equal(ledger.list().length, 1);

  assert.deepEqual([afterSearch, afterDuplicate, afterRead], [beforeProgress + 1, beforeProgress + 1, beforeProgress + 2]);
  assertRunningSnapshot(snapshots[beforeProgress] ?? '', original.taskId, query, '搜索资料');
  const readSnapshot = snapshots[afterRead - 1] ?? '';
  assertRunningSnapshot(readSnapshot, original.taskId, query, '查阅资料');
  assert.doesNotMatch(readSnapshot, ELAPSED_TIME);
  assert.equal(claim.mock.callCount(), 1);
  const prompts = enqueueSpeech.mock.calls.slice(askStart).map((call) => call.arguments[0]);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0] ?? '', /已耗时约\s*5\s*秒/u);
  assert.match(prompts[0] ?? '', new RegExp(`当前阶段：${HANDED_OFF_PROGRESS_STAGE}`, 'u'));
  assert.ok((prompts[0] ?? '').includes(query));
  assert.match(prompts[0] ?? '', /\brunning\b/u);
  for (const prompt of prompts.slice(1)) {
    assert.match(prompt, /已耗时约\s*12\s*秒/u);
    assert.match(prompt, /当前阶段：查阅资料/u);
    assert.doesNotMatch(prompt, /当前阶段：搜索资料/u);
  }
  assert.deepEqual(laneCalls, ['discard', 'speak', 'discard', 'speak', 'discard', 'speak']);
  for (const events of [noStage, withStage, withoutMemoryDispatch]) {
    assert.deepEqual(events.flatMap((event) => event.type === 'audio' ? [event.pcm] : []), [progressPcm]);
    assert.ok(events.some((event) => event.type === 'meta' && event.path === 'omni' && event.delegate === undefined));
    const done = events.at(-1);
    assert.ok(done?.type === 'done');
    assert.equal(done.fullText, spoken);
  }
});

test('T10 编排器 dispose 同步从内层解绑进度回调', (t) => {
  const progress = t.mock.fn<DshVoiceAgent['setNativeProgressHandler']>();
  const inner = { name: 'dsh', reply: async () => ({ text: '', speech: '' }), setNativeProgressHandler: progress };
  const host = new LiveOrchestrator({ inner });
  host.dispose();
  assert.equal(progress.mock.callCount(), 2);
  assert.equal(typeof progress.mock.calls[0]?.arguments[0], 'function');
  assert.deepEqual(progress.mock.calls[1]?.arguments, [null]);
});
