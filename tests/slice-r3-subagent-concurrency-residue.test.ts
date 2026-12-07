import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { VoiceAgent } from '../src/agent.ts';
import { BackgroundTaskBus, needsVerbatimRead } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { buildLiveReportPrompt, LIVE_BACKEND_TASK_DIRECTIVE } from '../src/persona.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-ledger-bridge.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentReplyView, BackgroundTaskReport, CancelTargetsInput } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { LiveSideband } from '../src/session/live-sideband.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import { SupersededStore } from '../src/session/superseded.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AskResult, AsyncDispatchTarget } from '../src/session/types.ts';
import { computeSpeechResidue, SENTENCE_COVERAGE_THRESHOLD } from '../src/speech-residue.ts';

const SESSION_ID = 'r3-parent-session';
const CHILD_A = 'r3-child-z';
const CHILD_B = 'r3-child-a';
const QUERY = '查一下两版配音和费沙陷落日期';
const RESULT_A = '新版配音结果已核对。';
const RESULT_B = '费沙陷落记录已核对。';

const child = (targetId: string): AsyncDispatchTarget => ({
  targetId, childId: targetId, kind: 'continuable_subagent',
});
const job = (targetId: string): AsyncDispatchTarget => ({ targetId, kind: 'job' });
const FANOUT = [child(CHILD_A), child(CHILD_B)].map((target) => ({
  ...target, parentSessionId: SESSION_ID,
}));
const HANDOFF = { text: '', speech: '', asyncDispatched: true, asyncDispatches: FANOUT } satisfies AgentReplyView;

const yml = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8');
const persona = yml.match(/^ {4}personaPrefix: \|-\r?\n((?:^ {6}[^\r\n]*\r?\n|^\r?\n)+)/m)?.[1]
  ?.replace(/^ {6}/gm, '').replace(/\r\n/g, '\n').trimEnd() ?? '';
const workRules = persona.match(/(?:^|\n)【怎么干活】([\s\S]*?)(?=\n【|$)/u)?.[1] ?? '';

function exceptionOf(rules: string, number: 1 | 4): string {
  const normalized = rules.replace(/[\x60]/gu, '').replace(/\*\*/gu, '').replace(/\s+/gu, ' ');
  const exceptionsAt = normalized.indexOf('例外');
  assert.notEqual(exceptionsAt, -1, '必须明确列出异步执行例外');
  const exceptions = normalized.slice(exceptionsAt);
  const numberedException = number + '.';
  const start = exceptions.indexOf(numberedException);
  assert.notEqual(start, -1, '必须明确写出例外 ' + number);
  const bodyStart = start + numberedException.length;
  const body = exceptions.slice(bodyStart);
  const next = body.search(/(?:[;；。]\s*[1-4][.、]\s|(?:不许|禁止|严禁|不得)只说)/u);
  return (next < 0 ? body : body.slice(0, next)).trim();
}

for (const [source, rules] of [
  ['personaPrefix【怎么干活】', workRules],
  ['LIVE_BACKEND_TASK_DIRECTIVE', LIVE_BACKEND_TASK_DIRECTIVE],
] as const) {
  test('S3.1 ' + source + ' 外部 MCP 查询强制异步、同轮并发，派发后只输出 [ASYNC]', () => {
    const policy = rules.split(/例外[：:]/u)[0]!.replace(/[\x60]/gu, '').replace(/\*\*/gu, '').replace(/\s+/gu, ' ');
    assert.match(policy, /(?:外部查询|外部事实|外部检索)[\s\S]*?mcp__\*|mcp__\*[\s\S]*?(?:外部查询|外部事实|外部检索)/iu);
    assert.match(policy, /考据/u);
    assert.match(policy, /业务(?:检索|查询)/u);
    assert.match(policy, /(?:必须|一律|只能|全部)[^。！？]*(?:异步[^。！？]*\bsubagent\b|\bsubagent\b[^。！？]*异步)/u);
    assert.match(policy, /(?:同轮|单轮|一轮|本轮)[^。！？]*(?:独立|并发)[^。！？]*(?:多个|多项|多条)[^。！？]*\bsubagent\b|(?:多项|多个|多条)[^。！？]*独立[^。！？]*(?:并发|扇出)[^。！？]*\bsubagent\b/u);
    assert.match(policy, /(?:独立[^。！？]*并发|并发[^。！？]*独立)/u);
    assert.match(policy, /(?:派发|返回)[^。！？]*\bid\b[^。！？]*(?:立刻|立即)[^。！？]*(?:只|仅)(?:输出|回(?:复)?)\s*\[ASYNC\]/iu);
  });

  test('S3.1 ' + source + ' 例外 4 只同步本机设备、会话控制与记忆工具', () => {
    const rule = exceptionOf(rules, 4);
    assert.doesNotMatch(rule, /轻量[^。；]*查询|外部(?:查询|检索|接口)/u);
    assert.match(rule, /本机[^。；]*设备/u);
    assert.match(rule, /会话控制/u);
    assert.match(rule, /记忆/u);
    assert.deepEqual(new Set(rule.match(/\b[a-z]+(?:_[a-z]+)+\b/gu) ?? []),
      new Set(['end_session', 'take_photo', 'take_photo_hq', 'search_sessions']));
    assert.match(rule, /\bremember\b/u);
    assert.match(rule, /主对话[^。；]*同步(?:调用|调)[^。；]*直接(?:给|返回)[^。；]*结果/u);
  });

  test('S3.1 ' + source + ' 例外 1 限定已知记忆且禁止凭参数记忆跳过已挂载 MCP', () => {
    const rule = exceptionOf(rules, 1);
    assert.match(rule, /纯记忆\s*[/／、或和与]\s*纯追问/u);
    assert.match(rule, /(?:仅限|只限|只能|只允许)[^。；]*(?:当前(?:对话)?上文|当前对话|本轮上文)[^。；]*MEMORY\.md/u);
    assert.match(rule, /(?:已知|已经|已有|明说|明确记录)/u);
    assert.match(rule, /(?:闲聊|寒暄)/u);
    assert.match(rule, /挂载[^。；]*(?:MCP|mcp__\*)[^。；]*(?:必须|务必|一律)[^。；]*(?:调用|调(?:用)?对应)/iu);
    assert.match(rule, /(?:严禁|禁止|不得|不许)[^。；]*参数记忆[^。；]*(?:跳过|绕过|直接(?:作答|回答))/u);
  });

  test('S3.1 守护 ' + source + ' 禁止空口承诺且当轮必须实际调工具', () => {
    const rule = rules.split(/\n\s*\n/u).find((part) =>
      ['我查一下', '我看看', '我帮你改'].every((example) => part.includes(example)));
    assert.ok(rule);
    assert.match(rule, /(?:不许|禁止|不得|严禁)(?:只说|空口说)[^。；]*我查一下[^。；]*我看看[^。；]*我帮你改[^。；]*(?:而不|却不)(?:调用|调)工具/u);
    assert.match(rule, /(?:必须|务必)\s*在(?:当前轮|本轮|当轮|这一轮)[^。；]*(?:调用|调)[^。；]*工具/u);
  });
}

test('S3.1 守护 personaPrefix 长度与固定小节', () => {
  assert.ok(persona.length < 3_200, 'personaPrefix 长度为 ' + persona.length);
  for (const section of ['身份', '性格', '怎么说话', '听岔了怎么办', '场景规则', '记忆', '情绪标签', '怎么干活']) {
    assert.ok(persona.includes('【' + section + '】'), '缺少小节 ' + section);
  }
});

const GENERATION = 7;
const TURN = { turn: 1 };

function openRouter(): TurnRouter {
  const router = new TurnRouter();
  router.beginAsk(0);
  void router.armForeground(null, QUERY);
  router.observeTurnBoundary({ type: 'turn/start', data: TURN }, SESSION_ID, SESSION_ID, true, GENERATION);
  return router;
}

function hostFact(router: TurnRouter, type: string, data: Record<string, unknown>): void {
  router.observeHostFact({ type, data: { ...data, ...TURN } }, SESSION_ID, SESSION_ID, GENERATION);
}

function started(router: TurnRouter, childSessionId: string): void {
  router.observeSubagentLifecycle({ kind: 'subagent_started', parentSessionId: SESSION_ID, childSessionId },
    SESSION_ID, GENERATION);
}

function sendCall(router: TurnRouter, callId: string, targetId: string): void {
  router.observeToolReceipt('tool/call', { ...TURN, name: 'send_message', callId, targetId });
}

function sendResult(
  router: TurnRouter,
  callId: string,
  targetId: string,
  flags: { readonly accepted?: boolean; readonly isError?: boolean } = { accepted: true },
): void {
  router.observeToolReceipt('tool/result', { ...TURN, callId, targetId, ...flags });
}

function assertDispatches(router: TurnRouter, expected: readonly AsyncDispatchTarget[]): void {
  assert.deepEqual(router.readAsyncDispatches(GENERATION), expected);
}

function fakeDshChild(): DshChild {
  const stdout = new EventEmitter();
  const child = new EventEmitter();
  const sessionId = SESSION_ID;
  const emit = (method: string, params: Record<string, unknown>): void => {
    stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'));
  };
  const stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write(line: string): boolean {
      const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
      const result = request.method === 'session/prompt'
        ? {}
        : request.method === 'session/resume'
          ? { sessionId }
          : request.method === 'session/cancel'
            ? { accepted: true }
            : request.method === 'session/fork'
              ? { sessionId }
              : {};
      stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n'));
      if (request.method === 'session/prompt') {
        const id = request.params['sessionId'] ?? sessionId;
        emit('session.status', { sessionId: id, status: 'running' });
        emit('session.event', { sessionId: id, event: { type: 'turn/start', seq: 1, data: { turn: 1 } } });
        emit('subagent.started', { parentSessionId: id, childSessionId: CHILD_A });
        emit('subagent.started', { parentSessionId: id, childSessionId: CHILD_B });
        emit('session.event', {
          sessionId: id,
          event: { type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: '[ASYNC]' }] } } },
        });
        emit('session.event', { sessionId: id, event: { type: 'turn/end', seq: 3, data: { turn: 1 } } });
        emit('session.status', { sessionId: id, status: 'idle' });
      }
      return true;
    },
    end(): void {
      this.writable = false;
      child.emit('close', 0);
    },
  });
  return Object.assign(child, {
    stdin, stdout, stderr: null,
    kill() { stdin.end(); return true; },
  }) as DshChild;
}

async function makeDshSession(t: TestContext): Promise<{ session: DshSession; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'slice-r3-'));
  const sessionFile = join(directory, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ id: SESSION_ID }));
  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SupersededStore.prototype, 'collect', () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => fakeDshChild());
  const session = new DshSession({ workDir: directory, sessionFile, timeoutMs: 2_000, mode: 'sdk' });
  t.after(() => {
    session.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return { session, directory };
}

test('S3.2 DshSession 以数组返回本轮全部目标且不填充旧单目标字段', async (t) => {
  const { session } = await makeDshSession(t);
  const result: AskResult = await session.ask('比较两项记录');
  const router = (session as unknown as { readonly router: TurnRouter }).router;
  assert.equal(router.isChildActive(CHILD_A), true);
  assert.equal(router.isChildActive(CHILD_B), true);
  assert.deepEqual(result.asyncDispatches, FANOUT);
  assert.equal((result as AskResult & { asyncTargetId?: string }).asyncTargetId, undefined);
  assert.equal((result as AskResult & { asyncChildId?: string }).asyncChildId, undefined);
  assert.equal((result as AskResult & { asyncParentSessionId?: string }).asyncParentSessionId, undefined);
  assert.equal((result as AskResult & { asyncKind?: string }).asyncKind, undefined);
});

test('S3.2 VoiceAgent 从 DshSession 完整透传多目标异步移交', async (t) => {
  const { session } = await makeDshSession(t);
  const agent = new VoiceAgent(session);
  t.after(() => agent.dispose());
  const reply = await agent.reply('比较两项记录');
  assert.equal(reply.asyncDispatched, true);
  assert.deepEqual(reply.asyncDispatches, FANOUT);
  assert.equal(reply.asyncTargetId, undefined);
  assert.equal(reply.asyncChildId, undefined);
  assert.equal(reply.asyncParentSessionId, undefined);
  assert.equal(reply.asyncKind, undefined);
});

test('S3.2 started 与 catalog 按首次出现顺序去重，旧入口拒绝多目标', () => {
  const router = openRouter();
  started(router, CHILD_A);
  hostFact(router, 'subagent/catalog', { childId: CHILD_B });
  hostFact(router, 'subagent/catalog', { childId: CHILD_A });
  started(router, CHILD_B);
  assertDispatches(router, [child(CHILD_A), child(CHILD_B)]);
  assert.equal(router.readAsyncDispatch(GENERATION), undefined);
});

test('S3.2 单目标数组保留旧入口的唯一目标', () => {
  const router = openRouter();
  started(router, CHILD_A);
  assert.deepEqual(router.readAsyncDispatch(GENERATION), child(CHILD_A));
  assertDispatches(router, [child(CHILD_A)]);
});

test('S3.2 守护旧单目标入口仍返回唯一目标', () => {
  const router = openRouter();
  started(router, CHILD_A);
  assert.deepEqual(router.readAsyncDispatch(), child(CHILD_A));
});

test('S3.2 send_message 按 callId 配对并去重，成功投递优先于 catalog', () => {
  const router = openRouter();
  started(router, 'catalog-only-child');
  sendCall(router, 'send-z', CHILD_A);
  sendCall(router, 'send-a', CHILD_B);
  sendCall(router, 'send-z-again', CHILD_A);
  sendResult(router, 'send-a', CHILD_B);
  sendResult(router, 'send-z-again', CHILD_A);
  sendResult(router, 'send-z', CHILD_A);
  assertDispatches(router, [child(CHILD_A), child(CHILD_B)]);
  assert.equal(router.readAsyncDispatch(), undefined);
});

test('S3.2 只将已观察到成功 result 的 send_message 计入扇出', () => {
  const router = openRouter();
  sendCall(router, 'send-missing', 'missing-child');
  sendCall(router, 'send-error', 'error-child');
  sendResult(router, 'send-error', 'error-child', { accepted: true, isError: true });
  sendCall(router, 'send-refused', 'refused-child');
  sendResult(router, 'send-refused', 'refused-child', { accepted: false });
  sendCall(router, 'send-ok-a', CHILD_A);
  sendResult(router, 'send-ok-a', CHILD_A);
  sendCall(router, 'send-ok-b', CHILD_B);
  sendResult(router, 'send-ok-b', CHILD_B);
  assertDispatches(router, [child(CHILD_A), child(CHILD_B)]);
});

test('S3.2 job/registered 返回按首次出现顺序去重的全部 job', () => {
  const router = openRouter();
  for (const jobId of ['job-z', 'job-a', 'job-z']) hostFact(router, 'job/registered', { jobId });
  assertDispatches(router, [job('job-z'), job('job-a')]);
  assert.equal(router.readAsyncDispatch(), undefined);
});

for (const evidence of ['冲突的送达结果', '送达与 job 混用', 'catalog 与 job 混用'] as const) {
  test('S3.2 守护 ' + evidence + ' 时整轮拒绝派发身份', () => {
    const router = openRouter();
    if (evidence === 'catalog 与 job 混用') {
      hostFact(router, 'subagent/catalog', { childId: CHILD_A });
    } else {
      sendCall(router, 'verified-send', CHILD_A);
      sendResult(router, 'verified-send', CHILD_A);
    }
    if (evidence === '冲突的送达结果') {
      sendCall(router, 'conflicting-send', CHILD_B);
      sendResult(router, 'conflicting-send', 'different-child');
    } else {
      hostFact(router, 'job/registered', { jobId: 'mixed-job' });
    }
    assertDispatches(router, []);
    assert.equal(router.readAsyncDispatch(), undefined);
  });
}

function envelope(ref: { taskId: string; attemptId: string }, childId: string, body: string): string {
  return ['【TASK_RESULT】', 'taskId=' + ref.taskId, 'attemptId=' + ref.attemptId,
    'childId=' + childId, 'body=' + body].join('\n');
}

for (const withFanout of [false, true]) {
  test('S3.2 ' + (withFanout ? '有扇出目标时 [ASYNC] 覆盖正文' : '守护无派发目标时 [ASYNC] 保留合法信封正文'), () => {
    const router = openRouter();
    const text = envelope({ taskId: 'task-r3', attemptId: 'attempt-r3' }, CHILD_A, RESULT_A);
    assert.equal(router.acceptAssistantText(TURN, text), true);
    if (withFanout) {
      started(router, CHILD_A);
      started(router, CHILD_B);
    } else {
      assertDispatches(router, []);
    }
    assert.equal(router.acceptAssistantText(TURN, '[ASYNC]'), true);
    assert.equal(router.readAssistantText(), withFanout ? '[ASYNC]' : text);
  });
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await setImmediate();
}

function bindings(ledger: InMemoryBackgroundTaskLedgerV2) {
  const tasks = ledger.list();
  assert.equal(new Set(tasks.map((task) => task.taskId)).size, tasks.length);
  const result = tasks.map((task) => {
    assert.equal(task.attempts.length, 1, '每个扇出任务必须只有一个 attempt');
    const attempt = task.attempts[0]!;
    assert.equal(attempt.state, 'running');
    assert.equal(attempt.binding?.delegated, true);
    assert.equal(attempt.binding?.kind, 'continuable_subagent');
    assert.ok(attempt.binding?.asyncTargetId);
    assert.equal(attempt.binding?.childId, attempt.binding?.asyncTargetId);
    assert.equal(attempt.binding?.parentSessionId, SESSION_ID);
    return { task, attempt, binding: attempt.binding! };
  });
  assert.equal(new Set(result.map(({ attempt }) => attempt.attemptId)).size, result.length);
  assert.equal(new Set(result.map(({ binding }) => binding.asyncTargetId)).size, result.length);
  return result;
}

function makeFanoutBus(
  t: TestContext,
  dispatches: readonly AsyncDispatchTarget[],
  options: { readonly onReport?: (report: BackgroundTaskReport) => void } = {},
) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  let executions = 0;
  const bus = new BackgroundTaskBus({
    ledger,
    maxAsyncPending: 10,
    runner: {
      execute: async () => ({
        text: '[ASYNC]',
        asyncDispatched: true,
        asyncDispatches: dispatches,
      }),
      cancelRunning: () => {},
    },
    onReport: options.onReport ?? (() => {}),
  });
  t.after(() => bus.dispose());
  return {
    ledger,
    bus,
    dispatch() {
      executions += 1;
      return bus.dispatch({ query: QUERY + ' ' + executions, source: 'tool_call' });
    },
  };
}

test('S3.2 BackgroundTaskBus 扇出为父任务与兄弟任务并保留 Ledger v2 1:1 绑定', async (t) => {
  const reports: BackgroundTaskReport[] = [];
  const fixture = makeFanoutBus(t, FANOUT, { onReport: (report) => reports.push(report) });
  const parent = fixture.dispatch();
  await drainMicrotasks();
  const created = bindings(fixture.ledger);
  assert.equal(created.length, 2);
  assert.equal(parent.taskId, created[0]?.task.taskId);
  assert.equal(parent.attemptId, created[0]?.attempt.attemptId);
  assert.deepEqual(created.map(({ binding }) => binding.asyncTargetId), [CHILD_A, CHILD_B]);

  // 宿主无信封回调按 target 分别结算两个目标，并各自产生一份播报。
  fixture.bus.ingestExternalAnnouncement(RESULT_A, undefined, QUERY, CHILD_A, {
    targetId: CHILD_A, childId: CHILD_A,
  });
  fixture.bus.ingestExternalAnnouncement(RESULT_B, undefined, QUERY, CHILD_B, {
    targetId: CHILD_B, childId: CHILD_B,
  });
  assert.deepEqual(created.map(({ task }) => fixture.ledger.get(task.taskId)?.attempts[0]?.state),
    ['completed', 'completed']);
  assert.equal(reports.length, 2);
  assert.deepEqual(new Set(reports.map((report) => report.taskId)), new Set(created.map(({ task }) => task.taskId)));
});

test('S3.2 父任务信封携兄弟 child 与 target 时确定性路由到对应兄弟任务', async (t) => {
  const reports: BackgroundTaskReport[] = [];
  const fixture = makeFanoutBus(t, FANOUT, { onReport: (report) => reports.push(report) });
  const parent = fixture.dispatch();
  await drainMicrotasks();
  const created = bindings(fixture.ledger);
  assert.equal(created.length, 2);
  const sibling = created.find(({ binding }) => binding.asyncTargetId === CHILD_B);
  assert.ok(sibling);

  fixture.bus.ingestExternalAnnouncement(
    envelope({ taskId: parent.taskId, attemptId: parent.attemptId! }, CHILD_B, RESULT_B),
    undefined,
    QUERY,
    CHILD_B,
    { targetId: CHILD_B, childId: CHILD_B },
  );

  assert.equal(fixture.ledger.get(sibling.task.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(fixture.ledger.get(created[0]!.task.taskId)?.attempts[0]?.state, 'running');
  assert.deepEqual(reports.map((report) => report.taskId), [sibling.task.taskId]);
});

test('S3.2 handoff 落账后按各自目标重放先到达的兄弟信封', async (t) => {
  let finishExecution!: (result: {
    readonly text: string;
    readonly asyncDispatched: true;
    readonly asyncDispatches: readonly AsyncDispatchTarget[];
  }) => void;
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      execute: async () => new Promise((resolve) => { finishExecution = resolve; }),
    },
    onReport: (report) => reports.push(report),
  });
  t.after(() => bus.dispose());
  const parent = bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainMicrotasks();
  assert.ok(parent.attemptId);
  for (const [targetId, childId, result] of [
    [CHILD_A, CHILD_A, RESULT_A],
    [CHILD_B, CHILD_B, RESULT_B],
  ] as const) {
    bus.ingestExternalAnnouncement(
      envelope({ taskId: parent.taskId, attemptId: parent.attemptId }, childId, result),
      undefined, QUERY, targetId, { targetId, childId },
    );
  }
  assert.equal(reports.length, 0, '未绑定时早到信封只能暂存，不能猜目标播报');

  finishExecution({ text: '[ASYNC]', asyncDispatched: true, asyncDispatches: FANOUT });
  await drainMicrotasks();
  const created = ledger.list();
  assert.equal(created.length, 2);
  assert.deepEqual(created.map((task) => task.attempts[0]?.state), ['completed', 'completed']);
  assert.equal(reports.length, 2);
  assert.deepEqual(new Set(reports.map((report) => report.taskId)), new Set(created.map((task) => task.taskId)));
});

test('S3.2 伪造 child 与错配 target 的回调保持 fail-closed', async (t) => {
  const reports: BackgroundTaskReport[] = [];
  const fixture = makeFanoutBus(t, FANOUT, { onReport: (report) => reports.push(report) });
  fixture.dispatch();
  await drainMicrotasks();
  const created = bindings(fixture.ledger);
  assert.equal(created.length, 2);

  fixture.bus.ingestExternalAnnouncement(
    envelope({ taskId: created[0]!.task.taskId, attemptId: created[0]!.attempt.attemptId }, 'forged-child', '伪造结果'),
    undefined, QUERY, CHILD_A, { targetId: CHILD_A, childId: 'forged-child' },
  );
  fixture.bus.ingestExternalAnnouncement(
    RESULT_A, undefined, QUERY, CHILD_B, { targetId: CHILD_B, childId: CHILD_A },
  );

  assert.deepEqual(created.map(({ task }) => fixture.ledger.get(task.taskId)?.attempts[0]?.state),
    ['running', 'running']);
  assert.deepEqual(reports, []);
});

test('S3.2 取消一个兄弟任务不影响另一目标的回调和播报', async (t) => {
  const reports: BackgroundTaskReport[] = [];
  const fixture = makeFanoutBus(t, FANOUT, { onReport: (report) => reports.push(report) });
  fixture.dispatch();
  await drainMicrotasks();
  const created = bindings(fixture.ledger);
  assert.equal(created.length, 2);
  assert.equal(fixture.bus.cancelTask(created[0]!.task.taskId).status, 'cancelled');

  fixture.bus.ingestExternalAnnouncement(RESULT_B, undefined, QUERY, CHILD_B, {
    targetId: CHILD_B, childId: CHILD_B,
  });

  assert.equal(fixture.ledger.get(created[0]!.task.taskId)?.attempts[0]?.state, 'cancelled');
  assert.equal(fixture.ledger.get(created[1]!.task.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.taskId, created[1]!.task.taskId);
});

test('S3.2 adoptDispatched 接受多目标扇出且保留兄弟独立 attempt', (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { execute: async () => assert.fail('adoptDispatched 不执行 runner') },
    onReport: () => {},
  });
  t.after(() => bus.dispose());
  bus.adoptDispatched({ query: QUERY, source: 'tool_call' }, { asyncDispatches: FANOUT });
  const created = bindings(ledger);
  assert.equal(created.length, 2);
  assert.deepEqual(created.map(({ binding }) => binding.asyncTargetId), [CHILD_A, CHILD_B]);
});

test('S3.2 多目标扇出逐 attempt 服从待决容量和异步超时', async (t) => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    now: () => clock.now(),
    maxAsyncPending: 1,
    asyncTimeoutMs: 100,
    runner: {
      execute: async () => ({
        text: '[ASYNC]',
        asyncDispatched: true,
        asyncDispatches: FANOUT,
      }),
    },
    onReport: () => {},
  });
  t.after(() => bus.dispose());
  bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainMicrotasks();

  const created = ledger.list();
  assert.equal(created.length, 2);
  assert.equal(created[0]?.attempts[0]?.binding?.asyncTargetId, CHILD_A);
  assert.equal(created[1]?.attempts[0]?.binding?.asyncTargetId, CHILD_B);
  assert.equal(created[0]?.attempts[0]?.state, 'unknown', '容量为一时最早待决目标按既定策略淘汰');
  assert.equal(created[1]?.attempts[0]?.state, 'running');
  assert.equal(clock.pending, 1);

  await clock.runUntil(100);
  assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.state), ['unknown', 'unknown']);
  assert.equal(clock.pending, 0);
});

test('S3.2 守护 adoptDispatched 缺少目标时按 missing_async_target 记 unknown', (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const reasons: string[] = [];
  const original = ledger.markUnknown.bind(ledger);
  t.mock.method(ledger, 'markUnknown', (taskId: string, attemptId: string, reason: string, atMs?: number) => {
    reasons.push(reason);
    return original(taskId, attemptId, reason, atMs);
  });
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { execute: async () => assert.fail('adoptDispatched 不执行 runner') },
    onReport: () => {},
  });
  t.after(() => bus.dispose());
  const handle = bus.adoptDispatched({ query: QUERY, source: 'tool_call' }, {});
  assert.equal(ledger.get(handle.taskId)?.attempts[0]?.state, 'unknown');
  assert.equal(ledger.get(handle.taskId)?.attempts[0]?.binding, undefined);
  assert.equal(reasons.length, 1);
});

test('S3.2 CascadeLedgerBridge 收养整组异步派发目标', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const bridge = new CascadeLedgerBridge({
    ledger,
    inner: {
      name: 'r3-cascade-inner',
      sessionId: SESSION_ID,
      reply: async () => HANDOFF,
    },
  });
  t.after(() => bridge.dispose());
  const identity = bridge.beginTurn();
  bridge.settleAsync(identity, Promise.resolve(HANDOFF), QUERY);
  await drainMicrotasks();
  assert.deepEqual(ledger.list().flatMap((task) =>
    task.attempts.map((attempt) => attempt.binding?.asyncTargetId)), [CHILD_A, CHILD_B]);
});

function turn(text: string, no = 1): TurnInput {
  return {
    no: asTurnNo(no), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false, text,
  };
}

function delegatedLane(): LiveAudioLane {
  const makeAnswer = () => ({
    sampleRate: 24_000,
    transcript: () => '我来查。',
    delegateReason: () => 'task' as const,
    delegateText: () => null,
    delegateCallId: () => 'r3-call',
    chunks: (async function* () { yield Buffer.from([1, 2]); })(),
  });
  return {
    willServe: () => true,
    claim: makeAnswer,
    discard: () => {},
    canSpeakBackground: () => true,
  };
}

function heldReply() {
  let resolve!: (reply: AgentReplyView) => void;
  const promise = new Promise<AgentReplyView>((done) => { resolve = done; });
  const calls: string[] = [];
  const inner = {
    name: 'r3-inner',
    sessionId: SESSION_ID,
    reply: async () => {
      calls.push('reply');
      return await promise;
    },
    cancelTargets: (targets: CancelTargetsInput) => { calls.push(JSON.stringify(targets)); },
  };
  return { inner, calls, resolve };
}

test('S3.2 LiveOrchestrator 中止在途回复后一次性取消全部扇出目标', async (t) => {
  const held = heldReply();
  const host = new LiveOrchestrator({ inner: held.inner });
  host.attachAudioLane(delegatedLane());
  t.after(() => held.resolve(HANDOFF));
  t.after(() => host.dispose());
  const abort = new AbortController();
  const pending = (async () => {
    for await (const _event of host.toEngine().respond(turn('请查一下两个外部事实'), abort.signal)) {}
  })();
  await drainMicrotasks();
  assert.ok(held.calls.includes('reply'));
  assert.equal(host.cancelBackgroundTasks(), true);
  held.resolve(HANDOFF);
  await pending;
  await drainMicrotasks();
  assert.ok(held.calls.includes(JSON.stringify({ cancelMain: false, childIds: [CHILD_A, CHILD_B], jobIds: [] }))
    || held.calls.includes(JSON.stringify({ cancelMain: false, childIds: [CHILD_A, CHILD_B] })));
});

test('S3.2 LiveOrchestrator 正常 runner 执行将全部 asyncDispatches 绑定到账本', async (t) => {
  const held = heldReply();
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const host = new LiveOrchestrator({ inner: held.inner, ledger });
  host.attachAudioLane(delegatedLane());
  t.after(() => held.resolve(HANDOFF));
  t.after(() => host.dispose());
  const pending = (async () => {
    for await (const _event of host.toEngine().respond(turn('请查一下两个外部事实'), new AbortController().signal)) {}
  })();
  await drainMicrotasks();
  held.resolve(HANDOFF);
  await pending;
  await drainMicrotasks();
  const created = ledger.list();
  assert.equal(created.length, 2);
  assert.deepEqual(created.flatMap((task) => task.attempts.map((attempt) => attempt.binding?.asyncTargetId)),
    [CHILD_A, CHILD_B]);
});

test('S3.2 LiveOrchestrator fallbackDsh 将全部 asyncDispatches 收养进总线', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const host = new LiveOrchestrator({
    inner: { name: 'r3-fallback-inner', sessionId: SESSION_ID, reply: async () => HANDOFF },
    ledger,
  });
  t.after(() => host.dispose());
  for await (const _event of host.toEngine().respond(turn('请查一下两项外部事实'), new AbortController().signal)) {}
  assert.deepEqual(ledger.list().flatMap((task) =>
    task.attempts.map((attempt) => attempt.binding?.asyncTargetId)), [CHILD_A, CHILD_B]);
});

test('S3.3 lotgh-6 保护多从句未播完的逗号尾实体并衔接后续句', () => {
  const fullText = '老版动画由小林清志配音，新版由手冢秀彰配音。费沙在12月30日陷落。';
  const result = computeSpeechResidue({
    fullText,
    transcript: '老版动画由小林清志配音，新版由',
    spokenBytes: 1_000_000,
    spokenMs: 10_000,
  });
  assert.equal(result.coveredSentenceCount, 0);
  assert.equal(result.remainingText, '新版由手冢秀彰配音。费沙在12月30日陷落。');
  assert.ok(result.remainingText.includes('手冢秀彰'));
  assert.ok(!result.remainingText.includes('老版动画由小林清志配音'));
});

test('S3.3 lotgh-7 剥离冒号导语，以改写句与日期推进到第三句', () => {
  const result = computeSpeechResidue({
    fullText: '五项核对结果：老版动画由小林清志配音，新版由手冢秀彰配音。费沙在12月30日陷落。伊谢尔伦要塞驻军正常。',
    transcript: '哥，老版是小林清志配的，新版换成了手冢秀彰。费沙在12/30陷落。',
    spokenBytes: 1_000_000,
    spokenMs: 10_000,
  });
  assert.equal(result.coveredSentenceCount, 2);
  assert.equal(result.remainingText, '伊谢尔伦要塞驻军正常。');
});

test('S3.3 守护单从句覆盖阈值与第二句独有转写不跳句', () => {
  assert.equal(SENTENCE_COVERAGE_THRESHOLD, 0.5);
  assert.equal(computeSpeechResidue({
    fullText: '甲乙丙丁戊。己庚辛。', transcript: '甲乙丙', spokenBytes: 100_000, spokenMs: 10_000,
  }).coveredSentenceCount, 1);
  assert.equal(computeSpeechResidue({
    fullText: '第一点，北京明天晴天二十度。第二点，上海明天晴天二十度。',
    transcript: '第二点，上海明天晴天二十度', spokenBytes: 100_000, spokenMs: 10_000,
  }).coveredSentenceCount, 0);
  assert.equal(computeSpeechResidue({
    fullText: '第一点，北京明天晴天二十度。第二点，北京明天晴天二十度。',
    transcript: '第二点，北京明天晴天二十度', spokenBytes: 100_000, spokenMs: 10_000,
  }).coveredSentenceCount, 0);
});

test('S3.3 具体日期、非日期时间及温度的逐字朗读判据', async (t) => {
  for (const text of [
    '费沙在12月30日陷落', '4 月 16 日', '6月13号', '2020年8月20日',
    '2020-08-20', '2020/08/20', '十二月三十日', '四月十六日', '六月十三日',
  ]) {
    await t.test(text, () => assert.equal(needsVerbatimRead(text), true));
  }
  for (const text of [
    '今年是2024年', '2026年11月', '晚上8点15分', '晚上8:15', '明天北京晴，12到22度',
  ]) {
    await t.test(text + ' 不是具体日期', () => assert.equal(needsVerbatimRead(text), false));
  }
});

test('S3.3 普通与续播汇报提示的逐字日期要求保留精确日期、专名和数字', () => {
  for (const resumeLeadIn of [false, true]) {
    const prompt = buildLiveReportPrompt({
      query: QUERY,
      summary: '费沙在12月30日陷落，手冢秀彰配音',
      verbatim: true,
      ...(resumeLeadIn ? { resumeLeadIn: true } : {}),
    });
    assert.match(prompt, /精确日期/u);
    assert.match(prompt, /保留/u);
    assert.match(prompt, /专有名词/u);
    assert.match(prompt, /数字/u);
    assert.match(prompt, /准确/u);
    assert.match(prompt, /12月30日/u);
    assert.match(prompt, /手冢秀彰/u);
  }
});
