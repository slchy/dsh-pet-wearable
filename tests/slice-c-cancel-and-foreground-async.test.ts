import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asTurnGen, asTurnNo } from '../src/causal.ts';
import type { TurnTicket } from '../src/dialog-fsm.ts';
import { hasCancelledAttemptForTarget } from '../src/ledger-spontaneous-bridge.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AskResult, JsonRpcNotice } from '../src/session/types.ts';
import type {
  BackgroundTaskLedgerV2,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
} from '../src/background-task-ledger-v2.ts';

const MAIN = 'main';
const require = createRequire(import.meta.url);
const SDK_PATCH = resolve(process.cwd(), 'scripts/patch-sdk-cancel.mjs');

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'slice-c-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function runPatch(args: readonly string[]) {
  return spawnSync(process.execPath, [SDK_PATCH, ...args], { encoding: 'utf8' });
}

function ticket(no: number, gen = 1): TurnTicket {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

function beginWindow(router: TurnRouter, no = 1, gen = 1): void {
  void router.armForeground(ticket(no, gen), '测试请求');
  router.noteTurnStart(no, 1);
}

function registerJob(router: TurnRouter, jobId: string, no = 1): void {
  router.observeHostFact(
    { type: 'job/registered', data: { jobId, owner: MAIN, turn: no } },
    MAIN,
    MAIN,
    1,
  );
}

function registerSubagent(router: TurnRouter, childId: string): void {
  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: MAIN,
    childSessionId: childId,
  }, MAIN, 1);
}

function activeTargets(router: TurnRouter, ticketValue?: TurnTicket) {
  return router.cancelTurn({
    ...(ticketValue === undefined ? {} : { ticket: ticketValue }),
    hasProc: true,
    sessionId: MAIN,
  });
}

function targetIds(decision: ReturnType<TurnRouter['cancelTurn']>) {
  return decision.type === 'cancel'
    ? { childIds: [...decision.childIds], jobIds: [...decision.jobIds] }
    : { childIds: [], jobIds: [] };
}

function sdkFixture(cancelCase = ''): string {
  return [
    'class JsonRpcServer {',
    '  constructor(sessions, ctx) { this.sessions = sessions; this.ctx = ctx; }',
    '  assertLiveAgent() {}',
    '  shutdown() { return { shutdown: true }; }',
    '  async handleRequest(method, params) {',
    '    switch (method) {',
    ...(cancelCase === '' ? [] : cancelCase.split('\n')),
    '\t\t\tcase "shutdown": return this.shutdown();',
    '      default: return null;',
    '    }',
    '  }',
    '}',
    'module.exports = { JsonRpcServer };',
    '',
  ].join('\n');
}

async function writeSdkFixture(directory: string, content: string): Promise<string> {
  const file = join(directory, 'dsh-sdk-jsonrpc-server', 'lib', 'index.js');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
  return file;
}

const ancestorCancelCase = [
  '\t\t\tcase "session/cancel": {',
  '\t\t\t\tconst { sessionId, childIds, jobIds } = params;',
  '\t\t\t\tconst rec = this.sessions.get(sessionId);',
  '\t\t\t\tconst subagents = this.ctx.get("subagents");',
  '\t\t\t\tconst interruptedChildren = [];',
  '\t\t\t\tfor (const childId of childIds ?? []) {',
  '\t\t\t\t\tawait subagents.interrupt(childId, { kind: "ancestor", agent: rec.handle.agent });',
  '\t\t\t\t\tinterruptedChildren.push(childId);',
  '\t\t\t\t}',
  '\t\t\t\tconst jobs = this.ctx.get("jobs");',
  '\t\t\t\tconst jobController = this.ctx.get("jobController");',
  '\t\t\t\tconst killedJobs = [];',
  '\t\t\t\tfor (const jobId of jobIds ?? []) {',
  '\t\t\t\t\tif (jobs) await jobs.kill(jobId, sessionId, "cancelled by user");',
  '\t\t\t\t\telse await jobController.kill({ sessionId, jobId });',
  '\t\t\t\t\tkilledJobs.push(jobId);',
  '\t\t\t\t}',
  '\t\t\t\treturn { accepted: true, interruptedChildren, killedJobs };',
  '\t\t\t}',
].join('\n');

test('S1 --check 要求祖先权限、两条作业取消路径和无旧权限入口', async (t) => {
  const directory = await temporaryDirectory(t);
  const cases = [
    ['unpatched', '', 3],
    ['ancestor', ancestorCancelCase, 0],
    ['missing-jobs-kill', ancestorCancelCase.replace('jobs.kill', 'jobs.stop'), 3],
    ['missing-controller-kill', ancestorCancelCase.replace('jobController.kill', 'jobController.stop'), 3],
    ['legacy-parent-session', ancestorCancelCase.replace('kind: "ancestor",', 'kind: "ancestor", parentSessionId: sessionId,'), 3],
    ['legacy-user-interrupt', ancestorCancelCase.replace('interruptedChildren.push(childId);',
      'await subagents.interruptByUser(childId); interruptedChildren.push(childId);'), 3],
  ] as const;
  for (const [name, cancelCase, expected] of cases) {
    await t.test(name, async () => {
      const source = sdkFixture(cancelCase);
      const file = await writeSdkFixture(join(directory, name), source);
      assert.equal(runPatch(['--check', file]).status, expected);
      assert.equal(await readFile(file, 'utf8'), source);
    });
  }
});

test('S1 取消补丁可写入未打补丁文件，重复执行幂等', async (t) => {
  const directory = await temporaryDirectory(t);
  const unpatched = await writeSdkFixture(join(directory, 'unpatched'), sdkFixture());
  const status = runPatch([unpatched]).status;
  const upgraded = await readFile(unpatched, 'utf8');
  assert.equal(status, 0);
  assert.doesNotMatch(upgraded, /\b(?:interruptByUser|parentSessionId)\b/u);
  assert.equal(runPatch(['--check', unpatched]).status, 0);
  const repeatedStatus = runPatch([unpatched]).status;
  assert.equal(repeatedStatus, 0);
  assert.equal(await readFile(unpatched, 'utf8'), upgraded);
});

function loadFakeSdkServer(file: string, services: Map<string, unknown>, calls: unknown[][] = []) {
  const { JsonRpcServer } = require(file) as {
    JsonRpcServer: new (
      sessions: Map<string, unknown>,
      ctx: { get(name: string): unknown },
    ) => { handleRequest(method: string, params: unknown): Promise<unknown> };
  };
  const rec = {
    handle: {
      agent: {
        cancel(...args: unknown[]) { calls.push(['main', ...args]); },
      },
    },
  };
  const server = new JsonRpcServer(
    new Map([[MAIN, rec]]),
    { get(name) { return services.get(name); } },
  );
  return { server, calls, agent: rec.handle.agent };
}

async function patchedFixture(t: TestContext, name: string): Promise<string> {
  const directory = await temporaryDirectory(t);
  const file = await writeSdkFixture(join(directory, name), sdkFixture());
  assert.equal(runPatch([file]).status, 0);
  return file;
}

test('S1 老参数默认只取消主轮并保留原取消选项', async (t) => {
  const file = await patchedFixture(t, 'main-default');
  const { server, calls } = loadFakeSdkServer(file, new Map());
  const result = await server.handleRequest('session/cancel', { sessionId: MAIN });
  assert.deepEqual(result, { accepted: true, interruptedChildren: [], killedJobs: [] });
  assert.deepEqual(calls, [['main', { kind: 'user' }, { keepInbox: true }]]);
});

test('S1 定向取消逐项捕获失败并继续中断后续子代理与作业', async (t) => {
  const file = await patchedFixture(t, 'targeted-cancel');
  const services = new Map<string, unknown>();
  const { server, calls, agent } = loadFakeSdkServer(file, services);
  const order: unknown[][] = [];
  services.set('subagents', {
    async interrupt(childId: string, authority?: { kind: string; agent?: unknown }) {
      order.push(['child', childId, authority]);
      if (authority?.kind !== 'ancestor' || authority.agent !== agent) {
        throw Object.assign(new Error('invalid ancestor authority'), { code: 'UNAUTHORIZED' });
      }
      if (childId === 'c1') throw new Error('interrupt failed');
    },
  });
  services.set('jobs', {
    async kill(jobId: string, sessionId: string, reason: string) {
      order.push(['job', jobId, sessionId, reason]);
    },
  });
  const result = await server.handleRequest('session/cancel', {
    sessionId: MAIN,
    cancelMain: false,
    childIds: ['c1', 'c2'],
    jobIds: ['j1'],
  });
  assert.deepEqual(result, { accepted: true, interruptedChildren: ['c2'], killedJobs: ['j1'] });
  assert.deepEqual(calls, [], 'cancelMain=false 不得取消主轮');
  assert.deepEqual(order, [
    ['child', 'c1', { kind: 'ancestor', agent }],
    ['child', 'c2', { kind: 'ancestor', agent }],
    ['job', 'j1', MAIN, 'cancelled by user'],
  ]);
});

test('S1 单个后台作业取消异常不阻断其余目标', async (t) => {
  const file = await patchedFixture(t, 'job-error-isolation');
  const services = new Map<string, unknown>();
  const { server } = loadFakeSdkServer(file, services);
  const attempted: string[] = [];
  services.set('jobs', {
    async kill(jobId: string) {
      attempted.push(jobId);
      if (jobId === 'j-fails') throw new Error('job kill failed');
    },
  });
  const result = await server.handleRequest('session/cancel', {
    sessionId: MAIN,
    cancelMain: false,
    jobIds: ['j-fails', 'j-succeeds'],
  });
  assert.deepEqual(result, {
    accepted: true,
    interruptedChildren: [],
    killedJobs: ['j-succeeds'],
  });
  assert.deepEqual(attempted, ['j-fails', 'j-succeeds']);
});

test('S1 作业服务缺失时回退 jobController，未知会话不接受', async (t) => {
  const file = await patchedFixture(t, 'job-fallback');
  const services = new Map<string, unknown>();
  const { server } = loadFakeSdkServer(file, services);
  const fallbackCalls: unknown[] = [];
  services.delete('jobs');
  services.set('jobController', {
    async kill(request: { sessionId: string; jobId: string }) {
      fallbackCalls.push(request);
      if (request.jobId === 'j2') throw new Error('fallback kill failed');
    },
  });
  assert.deepEqual(await server.handleRequest('session/cancel', {
    sessionId: MAIN, cancelMain: false, jobIds: ['j2', 'j3'],
  }), { accepted: true, interruptedChildren: [], killedJobs: ['j3'] });
  assert.deepEqual(fallbackCalls, [
    { sessionId: MAIN, jobId: 'j2' },
    { sessionId: MAIN, jobId: 'j3' },
  ]);
  assert.deepEqual(await server.handleRequest('session/cancel', { sessionId: 'missing' }), { accepted: false });
});

test('S2 子代理、catalog、send_message 与 job 注册进入活跃取消目标', () => {
  const lifecycle = new TurnRouter();
  registerSubagent(lifecycle, 'child-started');
  beginWindow(lifecycle);
  lifecycle.observeHostFact(
    { type: 'subagent/catalog', data: { childId: 'child-catalog', turn: 1 } }, MAIN, MAIN, 1,
  );
  lifecycle.observeToolReceipt('tool/call', {
    turn: 1, name: 'send_message', callId: 'send-1', arguments: { agent_id: 'child-message' },
  });
  lifecycle.observeToolReceipt('tool/result', {
    turn: 1, accepted: true, message: { toolCallId: 'send-1' },
  });
  assert.deepEqual(lifecycle.readAsyncDispatch(), {
    targetId: 'child-message', childId: 'child-message', kind: 'continuable_subagent',
  });
  registerJob(lifecycle, 'job-active');
  lifecycle.finishForeground();
  assert.deepEqual(activeTargets(lifecycle), {
    type: 'cancel', sessionId: MAIN, graceWaiter: null, droppedLease: false,
    cancelMain: false,
    childIds: ['child-started', 'child-catalog', 'child-message'],
    jobIds: ['job-active'],
  });
});

test('S2 终局通知、forget 与 clearTurnState 移除活跃取消目标', () => {
  const childTransitions: Array<{ before: ReturnType<typeof targetIds>; after: ReturnType<typeof targetIds> }> = [];
  const finished = new TurnRouter();
  registerSubagent(finished, 'child-finished');
  const finishedBefore = targetIds(activeTargets(finished));
  finished.observeSubagentLifecycle({
    kind: 'subagent_finished', parentSessionId: MAIN, childSessionId: 'child-finished', status: 'completed',
  }, MAIN, 1);
  childTransitions.push({ before: finishedBefore, after: targetIds(activeTargets(finished)) });

  for (const [childId, summary] of [
    ['child-notified', undefined],
    ['child-stopped', 'stopped before it finished'],
  ] as const) {
    const router = new TurnRouter();
    beginWindow(router);
    registerSubagent(router, childId);
    const before = targetIds(activeTargets(router));
    router.observeAnnouncementSource({
      type: 'user/message',
      data: {
        source: {
          kind: 'subagent-settled', senderSessionId: childId,
          ...(summary === undefined ? {} : { summary }),
        },
      },
    }, MAIN, MAIN, 1);
    router.finishForeground();
    childTransitions.push({ before, after: targetIds(activeTargets(router)) });
  }
  const forgottenChild = new TurnRouter();
  registerSubagent(forgottenChild, 'child-forgotten');
  const forgottenChildBefore = targetIds(activeTargets(forgottenChild));
  forgottenChild.forgetActiveSubagents(['child-forgotten']);
  childTransitions.push({
    before: forgottenChildBefore,
    after: targetIds(activeTargets(forgottenChild)),
  });
  assert.deepEqual(childTransitions, [
    { before: { childIds: ['child-finished'], jobIds: [] }, after: { childIds: [], jobIds: [] } },
    { before: { childIds: ['child-notified'], jobIds: [] }, after: { childIds: [], jobIds: [] } },
    { before: { childIds: ['child-stopped'], jobIds: [] }, after: { childIds: [], jobIds: [] } },
    { before: { childIds: ['child-forgotten'], jobIds: [] }, after: { childIds: [], jobIds: [] } },
  ]);

  const jobTransitions: Array<{ before: ReturnType<typeof targetIds>; after: ReturnType<typeof targetIds> }> = [];
  for (const [jobId, settledData] of [
    ['job-completed', { status: 'completed' }],
    ['job-failed', { status: 'failed' }],
    ['job-killed', { cause: 'kill', status: 'killed' }],
    ['job-torn-down', { cause: 'teardown' }],
  ] as const) {
    const router = new TurnRouter();
    beginWindow(router);
    registerJob(router, jobId);
    router.finishForeground();
    const before = targetIds(activeTargets(router));
    router.observeHostFact({
      type: 'job/settled', data: { jobId, owner: MAIN, ...settledData },
    }, MAIN, MAIN, 1);
    jobTransitions.push({ before, after: targetIds(activeTargets(router)) });
  }
  const forgottenJob = new TurnRouter();
  beginWindow(forgottenJob);
  registerJob(forgottenJob, 'job-forgotten');
  forgottenJob.finishForeground();
  const forgottenJobBefore = targetIds(activeTargets(forgottenJob));
  forgottenJob.forgetActiveJobs(['job-forgotten']);
  jobTransitions.push({ before: forgottenJobBefore, after: targetIds(activeTargets(forgottenJob)) });
  assert.deepEqual(jobTransitions, [
    ...['job-completed', 'job-failed', 'job-killed', 'job-torn-down', 'job-forgotten'].map((jobId) => ({
      before: { childIds: [], jobIds: [jobId] },
      after: { childIds: [], jobIds: [] },
    })),
  ]);

  const cleared = new TurnRouter();
  registerSubagent(cleared, 'child-clear');
  beginWindow(cleared);
  registerJob(cleared, 'job-clear');
  const beforeClear = targetIds(activeTargets(cleared));
  cleared.clearTurnState();
  assert.deepEqual([beforeClear, targetIds(activeTargets(cleared))], [
    { childIds: ['child-clear'], jobIds: ['job-clear'] },
    { childIds: [], jobIds: [] },
  ]);
});

test('S2 idle 仅有后台目标时取消目标且保持主相位 idle', () => {
  const idleBackground = new TurnRouter();
  registerSubagent(idleBackground, 'child-idle');
  beginWindow(idleBackground);
  registerJob(idleBackground, 'job-idle');
  idleBackground.finishForeground();
  assert.deepEqual(activeTargets(idleBackground), {
    type: 'cancel', sessionId: MAIN, graceWaiter: null, droppedLease: false,
    cancelMain: false, childIds: ['child-idle'], jobIds: ['job-idle'],
  });
  assert.equal(idleBackground.view().turnPhase, 'idle');
});

test('S2 前台运行中无票取消同时携带后台目标', () => {
  const running = new TurnRouter();
  beginWindow(running);
  registerSubagent(running, 'child-running');
  registerJob(running, 'job-running');
  const decision = activeTargets(running);
  assert.equal(decision.type, 'cancel');
  if (decision.type === 'cancel') {
    assert.equal(decision.sessionId, MAIN);
    assert.equal(decision.cancelMain, true);
    assert.deepEqual(decision.childIds, ['child-running']);
    assert.deepEqual(decision.jobIds, ['job-running']);
    assert.equal(decision.droppedLease, false);
    assert.equal(typeof decision.graceWaiter, 'function');
  }
});

test('S2 带票取消只取消匹配前台轮，过期票与无目标空闲保持保护', () => {
  const ticketed = new TurnRouter();
  const current = ticket(7, 2);
  beginWindow(ticketed, current.no, current.gen);
  registerSubagent(ticketed, 'child-ticketed');
  registerJob(ticketed, 'job-ticketed', current.no);
  assert.equal(activeTargets(ticketed, ticket(8, 2)).type, 'stale');
  const ticketDecision = activeTargets(ticketed, current);
  assert.equal(ticketDecision.type, 'cancel');
  if (ticketDecision.type === 'cancel') {
    assert.equal(ticketDecision.sessionId, MAIN);
    assert.equal(ticketDecision.cancelMain, true);
    assert.deepEqual(ticketDecision.childIds, []);
    assert.deepEqual(ticketDecision.jobIds, []);
    assert.equal(typeof ticketDecision.graceWaiter, 'function');
  }
  assert.deepEqual(activeTargets(new TurnRouter()), { type: 'noop' });
});

test('S2 不支持的无票取消只在确有活跃后台目标时拒绝', () => {
  const router = new TurnRouter();
  registerSubagent(router, 'child-unsupported');
  assert.deepEqual(router.cancelTurn({ hasProc: true, sessionId: MAIN, supported: false }), { type: 'unsupported' });
});

interface SessionSdkTestPort {
  readonly hasProc: boolean;
  readonly generation: number;
  readonly cancelSupported: boolean;
  rpc(method: string, params: unknown): Promise<unknown>;
  noteCancelSupported(): void;
  stop(): boolean;
}

interface SessionTestPort {
  sdk: SessionSdkTestPort;
  router: TurnRouter;
  openSessionId: string | null;
  handleLine(note: JsonRpcNotice): void;
}

function fakeSdk(session: DshSession, rpc: (method: string, params: unknown) => Promise<unknown>): SessionTestPort {
  const internal = session as unknown as SessionTestPort;
  const target = internal.sdk;
  internal.sdk = new Proxy(target, {
    get(real, key) {
      if (key === 'hasProc') return true;
      if (key === 'generation') return 1;
      if (key === 'cancelSupported') return true;
      if (key === 'rpc') return rpc;
      if (key === 'noteCancelSupported') return () => {};
      const value = Reflect.get(real, key, real) as unknown;
      return typeof value === 'function' ? value.bind(real) : value;
    },
  });
  internal.openSessionId = MAIN;
  return internal;
}

function seedSessionTargets(internal: SessionTestPort): void {
  internal.handleLine({
    method: 'subagent.started',
    params: { parentSessionId: MAIN, childSessionId: 'child-1' },
  });
  internal.router.beginAsk(1);
  void internal.router.armForeground(ticket(1), '初始前台轮');
  internal.handleLine({
    method: 'session.event',
    params: { sessionId: MAIN, event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
  });
  internal.handleLine({
    method: 'session.event',
    params: { sessionId: MAIN, event: {
      seq: 2, type: 'job/registered', data: { jobId: 'job-1', owner: MAIN, turn: 1 },
    } },
  });
  internal.handleLine({
    method: 'session.event',
    params: { sessionId: MAIN, event: { seq: 3, type: 'turn/end', data: { turn: 1 } } },
  });
  internal.router.finishForeground();
}

async function countTimers<T>(run: () => T): Promise<{ value: T; count: number }> {
  const original = globalThis.setTimeout;
  let count = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    count += 1;
    return original(...args);
  }) as typeof setTimeout;
  try {
    return { value: run(), count };
  } finally {
    globalThis.setTimeout = original;
  }
}

test('S3 空闲后台取消透传目标、确认后清理且不挂宽限定时器', async (t) => {
  const directory = await temporaryDirectory(t);
  const logs: string[] = [];
  const session = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'session.json'),
    log: (line) => { logs.push(line); },
  });
  t.after(() => session.stop());
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  const internal = fakeSdk(session, async (method, params) => {
    rpcCalls.push({ method, params });
    return { accepted: true, interruptedChildren: ['child-1'], killedJobs: ['job-1'] };
  });
  seedSessionTargets(internal);

  const first = await countTimers(() => session.cancelTurn());
  assert.equal(first.count, 0, '空闲后台取消不得挂前台取消宽限时器');
  await Promise.resolve();
  assert.deepEqual(rpcCalls, [{
    method: 'session/cancel',
    params: { sessionId: MAIN, cancelMain: false, childIds: ['child-1'], jobIds: ['job-1'] },
  }]);
  assert.ok(logs.some((line) => line.includes('child-1') && line.includes('job-1')));
  const second = await countTimers(() => session.cancelTurn());
  assert.equal(second.count, 0);
  assert.deepEqual(rpcCalls, [{
    method: 'session/cancel',
    params: { sessionId: MAIN, cancelMain: false, childIds: ['child-1'], jobIds: ['job-1'] },
  }], '确认成功后再次取消应为空操作');
});

test('S3 纯前台取消继续只发送 sessionId', async (t) => {
  const directory = await temporaryDirectory(t);
  const foreground = new DshSession({ workDir: directory, sessionFile: join(directory, 'foreground.json'), log: () => {} });
  t.after(() => foreground.stop());
  const foregroundCalls: unknown[] = [];
  const foregroundInternal = fakeSdk(foreground, async (_method, params) => {
    foregroundCalls.push(params);
    return { accepted: true };
  });
  void foregroundInternal.router.armForeground(ticket(2), '前台轮');
  foreground.cancelTurn(ticket(2));
  await Promise.resolve();
  assert.deepEqual(foregroundCalls, [{ sessionId: MAIN }], '纯前台取消保持旧 RPC 参数形状');
});

test('S3 旧版宿主未回传目标确认时提示升级并保留目标供重试', async (t) => {
  const directory = await temporaryDirectory(t);
  const legacyLogs: string[] = [];
  const legacy = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'legacy.json'),
    log: (line) => { legacyLogs.push(line); },
  });
  t.after(() => legacy.stop());
  const legacyCalls: unknown[] = [];
  const legacyInternal = fakeSdk(legacy, async (_method, params) => {
    legacyCalls.push(params);
    return { accepted: true };
  });
  seedSessionTargets(legacyInternal);
  legacy.cancelTurn();
  await Promise.resolve();
  assert.ok(legacyLogs.some((line) => line.includes('scripts/patch-sdk-cancel.mjs')));
  legacy.cancelTurn();
  await Promise.resolve();
  assert.equal(legacyCalls.length, 2, '缺少确认数组时保留目标以便重试');
});

function envelope(body: string): string {
  return `【TASK_RESULT】\ntaskId=task-1\nattemptId=attempt-1\nchildId=child-1\nbody=${body}`;
}

function sessionEvent(session: DshSession, seq: number, type: string, data: Record<string, unknown>): void {
  (session as unknown as SessionTestPort).handleLine({
    method: 'session.event',
    params: { sessionId: MAIN, event: { seq, type, data } },
  });
}

function startForegroundSession(session: DshSession): { router: TurnRouter; ticket: TurnTicket } {
  const internal = session as unknown as SessionTestPort;
  internal.openSessionId = MAIN;
  internal.router.beginAsk(1);
  const current = ticket(1);
  void internal.router.armForeground(current, 'Bangumi T6');
  sessionEvent(session, 1, 'turn/start', { turn: 1 });
  return { router: internal.router, ticket: current };
}

function taskResultAsk(text: string): AskResult {
  return { text, sessionId: MAIN, usage: null, durationMs: 1, resumed: true };
}

async function runSdkTailScenario(input: {
  readonly body: string;
  readonly notice?: 'subagent-settled' | 'agent-message' | 'tool-jobs';
  readonly ending: string;
  readonly dispatch?: 'subagent/catalog' | 'job/registered' | 'subagent.started';
}): Promise<{ session: DshSession; agent: VoiceAgent; reply: Awaited<ReturnType<VoiceAgent['reply']>>; router: TurnRouter }> {
  const session = new DshSession({ workDir: process.cwd(), sessionFile: join(tmpdir(), `slice-c-${Math.random()}.json`), log: () => {} });
  const { router } = startForegroundSession(session);
  const turn = 1;
  let seq = 2;
  sessionEvent(session, seq++, 'tool/call', {
    turn, callId: 'interrupt-1', name: 'interrupt_agent', arguments: { target: 'child-old' },
  });
  sessionEvent(session, seq++, 'tool/result', {
    turn, message: { toolCallId: 'interrupt-1' }, accepted: true,
  });
  sessionEvent(session, seq++, 'assistant/message', {
    turn, message: { content: [{ type: 'text', text: input.body }] },
  });
  if (input.notice !== undefined) {
    sessionEvent(session, seq++, 'user/message', {
      turn,
      source: {
        kind: input.notice,
        ...(input.notice === 'tool-jobs' ? {} : { senderSessionId: 'child-old' }),
      },
    });
  }
  if (input.dispatch === 'subagent.started') {
    (session as unknown as SessionTestPort).handleLine({
      method: 'subagent.started',
      params: { parentSessionId: MAIN, childSessionId: 'child-new' },
    });
  } else if (input.dispatch === 'subagent/catalog') {
    sessionEvent(session, seq++, 'subagent/catalog', { turn, childId: 'child-new' });
  } else if (input.dispatch === 'job/registered') {
    sessionEvent(session, seq++, 'job/registered', { turn, jobId: 'job-new', owner: MAIN });
  }
  sessionEvent(session, seq++, 'assistant/message', {
    turn, message: { content: [{ type: 'text', text: input.ending }] },
  });
  sessionEvent(session, seq, 'turn/end', { turn, reason: { kind: 'stop' } });
  const asyncDispatches = router.readAsyncDispatches();
  router.finishForeground();
  session.ask = async () => ({ ...taskResultAsk(router.view().assistantText), asyncDispatches });
  const agent = new VoiceAgent(session, () => {}, null);
  const reply = await agent.reply('Bangumi T6');
  return { session, agent, reply, router };
}

test('S4 SDK 前台拼接通知后尾步异步标记保留纯正文与信封正文', async (t) => {
  const plain = '已经核对到这一卷的正式标题。';
  const wrapped = envelope('后台核对结论仍须保留。');
  const endings = ['[ASYNC]', '[平静][ASYNC]', '【ASYNC】', '   '];
  for (const body of [plain, wrapped]) {
    for (const notice of ['subagent-settled', 'agent-message', 'tool-jobs'] as const) {
      for (const ending of endings) {
        await t.test(`${body === wrapped ? '合法信封' : '纯正文'} + ${notice} + ${JSON.stringify(ending)}`, async (subtest) => {
          const { session, agent, reply, router } = await runSdkTailScenario({ body, notice, ending });
          subtest.after(() => { agent.dispose(); session.stop(); });
          assert.equal(router.view().assistantText, body, `${notice} 后的 ${JSON.stringify(ending)} 应保留第 2 步`);
          assert.equal(reply.text, body === wrapped ? '后台核对结论仍须保留。' : plain);
          assert.equal(reply.speech, body === wrapped ? '后台核对结论仍须保留。' : plain);
          assert.notEqual(reply.asyncDispatched, true);
        });
      }
    }
  }
});

test('S4 无新异步派发时，合法任务信封单独保护前台尾步正文', async (t) => {
  const wrapped = envelope('后台核对结论仍须保留。');
  const noNotice = await runSdkTailScenario({ body: wrapped, ending: '[ASYNC]' });
  t.after(() => { noNotice.agent.dispose(); noNotice.session.stop(); });
  assert.equal(noNotice.router.view().assistantText, wrapped);
  assert.equal(noNotice.reply.speech, '后台核对结论仍须保留。');
  assert.notEqual(noNotice.reply.asyncDispatched, true);
});

test('S4 通知之后新宿主目标决定空尾步异步移交', async (t) => {
  const plain = '已经核对到这一卷的正式标题。';
  for (const dispatch of ['subagent/catalog', 'job/registered', 'subagent.started'] as const) {
    await t.test(dispatch, async (subtest) => {
      const guarded = await runSdkTailScenario({ body: plain, notice: 'subagent-settled', dispatch, ending: '' });
      subtest.after(() => { guarded.agent.dispose(); guarded.session.stop(); });
      assert.equal(guarded.router.view().assistantText, '', `${dispatch} 后新的移交仍应覆盖正文`);
      assert.equal(guarded.reply.asyncDispatched, true);
      assert.equal(guarded.reply.asyncDispatches?.length, 1);
      assert.equal(guarded.reply.asyncDispatches?.[0]?.targetId, dispatch === 'job/registered' ? 'job-new' : 'child-new');
    });
  }
});

function syntheticTask(attempt: PersistedAttemptV2, activeAttemptId = attempt.attemptId): PersistedBackgroundTaskV2 {
  return {
    taskId: 'task-1',
    activeAttemptId,
    query: '查询',
    source: 'tool_call',
    silent: false,
    createdAtMs: 0,
    updatedAtMs: 0,
    attempts: [attempt],
  };
}

function fakeLedger(task: PersistedBackgroundTaskV2, processEpoch = 'epoch-1'): BackgroundTaskLedgerV2 {
  return { processEpoch, list: () => [task] } as unknown as BackgroundTaskLedgerV2;
}

test('S5 已取消的当前尝试命中目标取消判据', () => {
  const base: PersistedAttemptV2 = {
    attemptId: 'attempt-1',
    state: 'cancelled',
    processEpoch: 'epoch-1',
    binding: { kind: 'continuable_subagent', asyncTargetId: 'child-1', delegated: true },
  };
  const event = { targetId: 'child-1', kind: 'continuable_subagent' } as const;
  assert.equal(hasCancelledAttemptForTarget(fakeLedger(syntheticTask(base)), event), true);
});

test('S5 非当前 epoch、状态、kind 或委派目标不命中取消判据', () => {
  const base: PersistedAttemptV2 = {
    attemptId: 'attempt-1',
    state: 'cancelled',
    processEpoch: 'epoch-1',
    binding: { kind: 'continuable_subagent', asyncTargetId: 'child-1', delegated: true },
  };
  const event = { targetId: 'child-1', kind: 'continuable_subagent' } as const;
  const outcomes: boolean[] = [];
  for (const state of ['running', 'completed', 'failed'] as const) {
    outcomes.push(hasCancelledAttemptForTarget(fakeLedger(syntheticTask({ ...base, state })), event));
  }
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger(syntheticTask(base)), { targetId: 'child-1', kind: 'job' }));
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger(syntheticTask({ ...base, processEpoch: 'old-epoch' })), event));
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger(syntheticTask({
    ...base, binding: { ...base.binding!, delegated: false },
  })), event));
  const superseded: PersistedBackgroundTaskV2 = {
    ...syntheticTask(base),
    activeAttemptId: 'attempt-2',
    attempts: [
      { ...base, supersededBy: 'attempt-2' },
      { attemptId: 'attempt-2', state: 'running', processEpoch: 'epoch-1' },
    ],
  };
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger(superseded), event));
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger(syntheticTask({
    ...base, supersededBy: 'attempt-2',
  })), event));
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger({
    ...syntheticTask(base), activeAttemptId: 'attempt-2',
  }), event));
  outcomes.push(hasCancelledAttemptForTarget(fakeLedger(syntheticTask(base)), { targetId: 'another-child', kind: event.kind }));
  assert.deepEqual(outcomes, [false, false, false, false, false, false, false, false, false, false]);
});

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; started(): void; waitStarted: Promise<void> } {
  let resolvePromise!: (value: T) => void;
  let resolveStarted!: () => void;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  const waitStarted = new Promise<void>((resolve) => { resolveStarted = resolve; });
  return { promise, resolve: resolvePromise, started: resolveStarted, waitStarted };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('目标状态未在 2 秒内成立');
    await setImmediate();
  }
}

async function openTestLedger(t: TestContext) {
  const directory = await temporaryDirectory(t);
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'tasks.jsonl'),
    processEpoch: 'slice-c-epoch',
  });
  t.after(() => ledger.close());
  return ledger;
}

test('S5 迟到的已取消目标只审计，不暂存到未绑定收件箱', async (t) => {
  const ledger = await openTestLedger(t);
  const logs: string[] = [];
  const pending = deferred<{ text: string; speech: string; asyncDispatched?: boolean; asyncTargetId?: string; asyncChildId?: string; asyncKind?: 'continuable_subagent' }>();
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      async execute(request) {
        if (request.query === 'task-2') {
          pending.started();
          return pending.promise;
        }
        return {
          text: '[ASYNC]', speech: '', asyncDispatched: true,
          asyncTargetId: 'child-1', asyncChildId: 'child-1', asyncKind: 'continuable_subagent',
        };
      },
      cancelRunning() {},
    },
    onReport: () => {},
    log: (line) => { logs.push(line); },
  });
  t.after(() => bus.dispose());

  const taskOne = bus.adoptDispatched(
    { query: 'task-1', source: 'tool_call', turnNo: 1 },
    { asyncTargetId: 'child-1', asyncChildId: 'child-1', asyncKind: 'continuable_subagent' },
  );
  assert.equal(bus.cancelAll('user_cancel'), true);
  assert.equal(taskOne.state(), 'cancelled');
  assert.equal(ledger.get(taskOne.taskId)?.attempts[0]?.state, 'cancelled');

  const taskTwo = bus.dispatch({ query: 'task-2', source: 'tool_call', turnNo: 2 });
  await pending.waitStarted;
  assert.equal(bus.cancelNativeExecution({
    targetId: 'child-1', kind: 'continuable_subagent', reason: 'late host cancellation',
  }), false);
  assert.equal(logs.some((line) => line.includes('原生取消早于 handoff 到达')), false);
  assert.equal((bus as unknown as { unboundInbox: { size: number } }).unboundInbox.size, 0);
  pending.resolve({ text: '第二项完成', speech: '第二项完成' });
  await until(() => ledger.get(taskTwo.taskId)?.attempts[0]?.state === 'completed');
  bus.dispose();
});

test('S5 未取消的新目标仍早到暂存，并在 handoff 时重放为 cancelled', async (t) => {
  const freshLedger = await openTestLedger(t);
  const freshLogs: string[] = [];
  const freshRun = deferred<{
    text: string;
    speech: string;
    asyncDispatched: boolean;
    asyncTargetId: string;
    asyncChildId: string;
    asyncKind: 'continuable_subagent';
  }>();
  const freshBus = new BackgroundTaskBus({
    ledger: freshLedger,
    runner: {
      async execute() {
        freshRun.started();
        return freshRun.promise;
      },
    },
    onReport: () => {},
    log: (line) => { freshLogs.push(line); },
  });
  t.after(() => freshBus.dispose());
  const fresh = freshBus.dispatch({ query: 'fresh target', source: 'tool_call', turnNo: 3 });
  await freshRun.waitStarted;
  assert.equal(freshBus.cancelNativeExecution({
    targetId: 'child-fresh', kind: 'continuable_subagent', reason: 'early host cancellation',
  }), false);
  assert.equal((freshBus as unknown as { unboundInbox: { size: number } }).unboundInbox.size, 1);
  assert.equal(freshLogs.some((line) => line.includes('原生取消早于 handoff 到达')), true);
  freshRun.resolve({
    text: '[ASYNC]', speech: '', asyncDispatched: true,
    asyncTargetId: 'child-fresh', asyncChildId: 'child-fresh', asyncKind: 'continuable_subagent',
  });
  await until(() => freshLedger.get(fresh.taskId)?.attempts[0]?.state === 'cancelled');
  assert.equal((freshBus as unknown as { unboundInbox: { size: number } }).unboundInbox.size, 0);
  freshBus.dispose();
});

test('S2/S3/S4 审计补强：只读不复活目标、迟到确认不删重派目标、旧轮通知不误锁正文', async (t) => {
  // 1. readAsyncDispatch 不复活已遗忘/已结算的 send_message 目标
  const router = new TurnRouter();
  beginWindow(router, 1, 1);
  router.observeToolReceipt('tool/call', {
    turn: 1, name: 'send_message', callId: 'sm-1', arguments: { agent_id: 'child-msg' },
  });
  router.observeToolReceipt('tool/result', {
    turn: 1, accepted: true, message: { toolCallId: 'sm-1' },
  });
  router.forgetActiveSubagents(['child-msg']);
  assert.equal(router.readAsyncDispatch()?.targetId, 'child-msg');
  router.finishForeground();
  assert.deepEqual(activeTargets(router), { type: 'noop' });

  // 2. 取消 RPC 飞行期间重新激活同一子代理，迟到确认不得抹掉新激活记录
  const directory = await temporaryDirectory(t);
  const session = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'session.json'),
    log: () => {},
  });
  t.after(() => session.stop());
  const firstRpc = deferred<{ accepted: true; interruptedChildren: string[]; killedJobs: string[] }>();
  const rpcCalls: Array<Record<string, unknown>> = [];
  const port = fakeSdk(session, (_method, params) => {
    rpcCalls.push(params as Record<string, unknown>);
    if (rpcCalls.length === 1) return firstRpc.promise;
    return Promise.resolve({ accepted: true, interruptedChildren: ['child-re'], killedJobs: [] });
  });
  port.openSessionId = MAIN;
  port.router.observeSubagentLifecycle({
    kind: 'subagent_started', parentSessionId: MAIN, childSessionId: 'child-re',
  }, MAIN, 1);
  session.cancelTurn();
  assert.equal(rpcCalls.length, 1);
  // 取消飞行期间同一子代理被新轮重新激活
  port.router.observeSubagentLifecycle({
    kind: 'subagent_started', parentSessionId: MAIN, childSessionId: 'child-re',
  }, MAIN, 1);
  firstRpc.resolve({ accepted: true, interruptedChildren: ['child-re'], killedJobs: [] });
  await setImmediate();
  // 新激活记录仍在，下一次无票取消仍必须下发 child-re
  session.cancelTurn();
  assert.equal(rpcCalls.length, 2);
  assert.deepEqual(rpcCalls[1]?.['childIds'], ['child-re']);

  // 3. 上一轮迟到通知不得误锁当前普通前台轮的正文保护
  const staleNotice = new TurnRouter();
  beginWindow(staleNotice, 2, 1);
  staleNotice.acceptAssistantText({ turn: 2 }, '普通前台先发正文');
  staleNotice.observeAnnouncementSource({
    type: 'user/message',
    data: { turn: 1, source: { kind: 'subagent-settled', senderSessionId: 'old-child' } },
  }, MAIN, MAIN, 1);
  staleNotice.acceptAssistantText({ turn: 2 }, '[ASYNC]');
  assert.equal(staleNotice.view().assistantText, '[ASYNC]');

  // 4. 无 callId 回执不得抢占带 callId 的 send_message 并提前登记目标
  const strictPair = new TurnRouter();
  beginWindow(strictPair, 3, 1);
  strictPair.observeToolReceipt('tool/call', {
    turn: 3, name: 'send_message', callId: 'call-strict', arguments: { agent_id: 'child-strict' },
  });
  strictPair.observeToolReceipt('tool/result', { turn: 3, accepted: true });
  strictPair.observeToolReceipt('tool/result', {
    turn: 3, accepted: false, isError: true, message: { toolCallId: 'call-strict' },
  });
  strictPair.finishForeground();
  assert.deepEqual(activeTargets(strictPair), { type: 'noop' });

  // 5. tool/result 先于 tool/call 乱序到达时仍登记活跃子代理并复置前台正文保护
  const outOfOrder = new TurnRouter();
  beginWindow(outOfOrder, 4, 1);
  outOfOrder.acceptAssistantText({ turn: 4 }, '先说一句');
  outOfOrder.observeAnnouncementSource({
    type: 'user/message',
    data: { turn: 4, source: { kind: 'subagent-settled', senderSessionId: 'old-child' } },
  }, MAIN, MAIN, 1);
  outOfOrder.observeToolReceipt('tool/result', {
    turn: 4, accepted: true, message: { toolCallId: 'call-ooo' },
  });
  outOfOrder.observeToolReceipt('tool/call', {
    turn: 4, name: 'send_message', callId: 'call-ooo', arguments: { agent_id: 'child-ooo' },
  });
  outOfOrder.acceptAssistantText({ turn: 4 }, '[ASYNC]');
  assert.equal(outOfOrder.view().assistantText, '[ASYNC]');
  outOfOrder.finishForeground();
  assert.deepEqual(activeTargets(outOfOrder), {
    type: 'cancel',
    sessionId: MAIN,
    graceWaiter: null,
    droppedLease: false,
    cancelMain: false,
    childIds: ['child-ooo'],
    jobIds: [],
  });

  // 6. 上一轮迟到 subagent-settled 不得误删当前轮刚续写的活跃子代理
  const staleSettled = new TurnRouter();
  beginWindow(staleSettled, 5, 1);
  staleSettled.observeToolReceipt('tool/call', {
    turn: 5, name: 'send_message', callId: 'call-reawake', arguments: { agent_id: 'child-reawake' },
  });
  staleSettled.observeToolReceipt('tool/result', {
    turn: 5, accepted: true, message: { toolCallId: 'call-reawake' },
  });
  staleSettled.observeAnnouncementSource({
    type: 'user/message',
    data: { turn: 4, source: { kind: 'subagent-settled', senderSessionId: 'child-reawake' } },
  }, MAIN, MAIN, 1);
  staleSettled.observeHostCancellation({
    type: 'user/message',
    data: {
      turn: 4,
      source: { kind: 'subagent-settled', senderSessionId: 'child-reawake', summary: 'Subagent stopped' },
    },
  }, MAIN, MAIN, 1);
  staleSettled.finishForeground();
  assert.deepEqual(activeTargets(staleSettled), {
    type: 'cancel',
    sessionId: MAIN,
    graceWaiter: null,
    droppedLease: false,
    cancelMain: false,
    childIds: ['child-reawake'],
    jobIds: [],
  });
});
