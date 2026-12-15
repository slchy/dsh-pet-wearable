import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { classifyBackendError, isAbortBackendError } from '../src/backend-error.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { VOICE_HEADLESS_PERSONA } from '../src/persona.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import { TaskBoard, type ChildFact } from '../src/task-board.ts';
import { createFakeSdkHarness } from './helpers/fake-sdk.ts';

type Listener = (payload: unknown) => unknown;
type PluginContext = { on(event: string, listener: Listener): () => void };

function pluginEvents() {
  const listeners = new Map<string, Listener>();
  const on: PluginContext['on'] = (event, listener) => {
    listeners.set(event, listener);
    return () => { listeners.delete(event); };
  };
  return { on, listeners };
}

const { apply: applyGuard, createVoiceReportTool } = await import(
  new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href
) as {
  apply(ctx: PluginContext & { tools: unknown }): void;
  createVoiceReportTool(): {
    description: string;
    parameters: {
      properties: { entries: { items: { properties: { source_ids: { description: string } } } } };
    };
  };
};

const { apply: applyVoiceLive } = await import(
  new URL('../mcp/voice-live/index.mjs', import.meta.url).href
) as { apply(ctx: PluginContext): void };

const FINISHED_NOTICE = /Background subagent <name> finished/u;
const DISPATCH_NAME = /(?:派发|调度|dispatch)[^。；\n]{0,72}\bname\b/iu;

function assertNameGuidance(text: string): void {
  assert.match(text, FINISHED_NOTICE);
  assert.doesNotMatch(text, /<UUID>/iu);
  assert.match(text, DISPATCH_NAME);
  assert.match(text, /\bjobId\b/u);
}

test('D1-S1 getAll supplies the root deny list and external MCP catalog', () => {
  const { on, listeners } = pluginEvents();
  const restrictions: unknown[] = [];
  const contexts: { name: string; text: () => string }[] = [];
  const tools = {
    guard: () => () => {},
    getAll: () => [
      { name: 'mcp__weather__current', description: 'Current conditions' },
      { name: 'mcp__rail__lookup' },
      { name: 'mcp__camera__take_photo' },
      { name: 'mcp__sessions__search_sessions' },
      { name: 'subagent' },
    ],
  };
  applyGuard({ on, tools });
  const created = listeners.get('agent/created');
  assert.ok(created);
  created({
    agent: {
      session: { header: {} },
      ctx: {
        tools: {
          restrict(spec: unknown) {
            restrictions.push(spec);
            return () => {};
          },
        },
        systemPrompt: {
          context(spec: (typeof contexts)[number]) { contexts.push(spec); },
        },
      },
    },
  });

  assert.deepEqual(restrictions, [{ deny: ['mcp__rail__lookup', 'mcp__weather__current'] }]);
  const catalog = contexts.find((context) => context.name === 'voice-external-mcp-catalog');
  assert.ok(catalog);
  const text = catalog.text();
  assert.match(text, /mcp__rail__lookup/u);
  assert.match(text, /mcp__weather__current（Current conditions）/u);
  assert.doesNotMatch(text, /mcp__(?:camera|sessions)__/u);
});

test('D1-S1 voice_report and source_ids describe DSH completion names', () => {
  const tool = createVoiceReportTool();
  assertNameGuidance(tool.description);
  assertNameGuidance(tool.parameters.properties.entries.items.properties.source_ids.description);
});

async function openVoiceLive(t: TestContext) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: t.signal });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const { on, listeners } = pluginEvents();
  const connected = once(server, 'connection', { signal: t.signal });
  const previousPort = process.env.VOICE_LIVE_PORT;
  process.env.VOICE_LIVE_PORT = String(address.port);
  try {
    applyVoiceLive({ on });
  } finally {
    if (previousPort === undefined) delete process.env.VOICE_LIVE_PORT;
    else process.env.VOICE_LIVE_PORT = previousPort;
  }
  const [socket] = await connected as [Socket];
  const observer = listeners.get('agent/assistant-stream');
  assert.ok(observer, 'voice-live must subscribe to agent/assistant-stream');
  assert.equal(listeners.has('llm/stream'), false);
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  t.after(() => lines.close());

  return {
    observer,
    listeners,
    async readFrames() {
      const frames: unknown[] = [];
      await observer(payload('barrier', end));
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (frame?.s === 'barrier' && frame?.t === 'end') return frames;
        frames.push(frame);
      }
      assert.fail('sideband closed before the final end frame');
    },
  };
}

const payload = (id: unknown, frame: unknown) => ({
  sessionId: 'wrong-top-level-session',
  agent: { session: { id } },
  frame,
});
const chunk = (text: unknown) => ({ type: 'chunk', chunk: { type: 'text-delta', text } });
const end = { type: 'end' };

test('D1-S2 assistant-stream sends isolated NDJSON deltas and counts over TCP', { timeout: 5_000 }, async (t) => {
  const { observer, readFrames } = await openVoiceLive(t);
  const a = 'live-a';
  const b = 'live-b';

  for (const event of [
    payload(a, chunk('一\n段')),
    payload(b, chunk('乙')),
    undefined,
    null,
    payload(undefined, chunk('missing id')),
    payload('', end),
    payload(42, chunk('non-string id')),
    { frame: end },
    payload(a, null),
    payload(b, { type: 'chunk', chunk: null }),
    payload(a, { type: 'chunk', chunk: { type: 'tool-call', text: 'tool text' } }),
    payload(a, chunk('')),
    payload(b, chunk(42)),
    payload(a, chunk('末尾')),
    payload(a, end),
    payload(a, chunk('新轮')),
    payload(b, end),
    payload(a, end),
    payload('empty-stream', end),
  ]) {
    await observer(event);
  }

  assert.deepEqual(await readFrames(), [
    { t: 'delta', s: a, text: '一\n段' },
    { t: 'delta', s: b, text: '乙' },
    { t: 'delta', s: a, text: '末尾' },
    { t: 'end', s: a, tokens: 2 },
    { t: 'delta', s: a, text: '新轮' },
    { t: 'end', s: b, tokens: 1 },
    { t: 'end', s: a, tokens: 1 },
    { t: 'end', s: 'empty-stream', tokens: 0 },
  ]);
});

test('D1-S2 start replaces the unfinished stream count for the same session', { timeout: 5_000 }, async (t) => {
  const { observer, readFrames } = await openVoiceLive(t);
  const id = 'restarted-stream';
  await observer(payload(id, chunk('旧一')));
  await observer(payload(id, chunk('旧二')));
  await observer(payload(id, { type: 'start' }));
  await observer(payload(id, chunk('新')));
  await observer(payload(id, end));

  assert.deepEqual(await readFrames(), [
    { t: 'delta', s: id, text: '旧一' },
    { t: 'delta', s: id, text: '旧二' },
    { t: 'delta', s: id, text: '新' },
    { t: 'end', s: id, tokens: 1 },
  ]);
});

const disposedSessionId = 'disposed-stream';
for (const [field, disposedPayload] of [
  ['session.id', { session: { id: disposedSessionId }, agent: { session: { id: 'live-neighbor' } } }],
  ['agent.session.id', { agent: { session: { id: disposedSessionId } }, sessionId: 'live-neighbor' }],
  ['sessionId', { sessionId: disposedSessionId }],
] as const) {
  test('D1-S2 disposal by ' + field + ' clears only the disposed stream', { timeout: 5_000 }, async (t) => {
    const { observer, listeners, readFrames } = await openVoiceLive(t);
    const dispose = listeners.get('agent/disposed');
    assert.ok(dispose, 'voice-live must subscribe to agent/disposed');
    const id = disposedSessionId;
    const neighbor = 'live-neighbor';
    await observer(payload(id, chunk('旧一')));
    await observer(payload(neighbor, chunk('并发')));
    await observer(payload(id, chunk('旧二')));
    await dispose(disposedPayload);
    await observer(payload(id, chunk('新')));
    await observer(payload(id, end));
    await observer(payload(neighbor, end));

    assert.deepEqual(await readFrames(), [
      { t: 'delta', s: id, text: '旧一' },
      { t: 'delta', s: neighbor, text: '并发' },
      { t: 'delta', s: id, text: '旧二' },
      { t: 'delta', s: id, text: '新' },
      { t: 'end', s: id, tokens: 1 },
      { t: 'end', s: neighbor, tokens: 1 },
    ]);
  });
}

const PARENT = 'd1-parent';

for (const [label, result] of [
  ['an empty object', {}],
  ['the matching sessionId', { sessionId: PARENT }],
  ['the matching sessionId with resumed true', { sessionId: PARENT, resumed: true }],
] as const) {
  test('D1-S3 resume leases the requested session for ' + label, async (t) => {
    const { session, plans, records } = createFakeSdkHarness(t, {
      prefix: 'd1-resume-', parentSessionId: PARENT,
      onRpc(sdk, rpc) {
        if (rpc.method !== 'session/resume') return false;
        sdk.send({ id: rpc.id, result });
        return true;
      },
    });
    const resumed = await session.resumeForContinuation(PARENT);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, PARENT);
    assert.ok(resumed.leaseId);

    const prompt = '继续查证';
    plans.set(prompt, { turn: 1, text: '已经核实。' });
    const reply = await session.askContinuation(prompt, resumed.leaseId);
    assert.equal(reply.sessionId, PARENT);
    assert.equal(reply.resumed, true);
    assert.equal(reply.text, '已经核实。');
    assert.deepEqual(
      records.filter(({ method }) => method === 'session/resume' || method === 'session/prompt')
        .map(({ method, params }) => [method, params.sessionId]),
      [['session/resume', PARENT], ['session/prompt', PARENT]],
    );
  });
}

for (const [label, result] of [
  ['mismatched sessionId', { sessionId: 'other' }],
  ['non-object result', null],
  ['an empty array', []],
  ['resumed false without a sessionId', { resumed: false }],
  ['ok false without a sessionId', { ok: false }],
  ['an unrelated non-empty result', { foo: 1 }],
  ['resumed false with the matching sessionId', { sessionId: PARENT, resumed: false }],
] as const) {
  test('D1-S3 resume rejects ' + label, async (t) => {
    const { session, records } = createFakeSdkHarness(t, {
      prefix: 'd1-resume-rejected-', parentSessionId: PARENT,
      onRpc(sdk, rpc) {
        if (rpc.method !== 'session/resume') return false;
        sdk.send({ id: rpc.id, result });
        return true;
      },
    });
    const resumed = await session.resumeForContinuation(PARENT);
    assert.equal(resumed.resumed, false);
    assert.equal(resumed.leaseId, undefined);
    assert.equal(session.currentSessionId, PARENT);
    assert.equal((await session.askContinuation('不得发送')).sessionId, null);
    assert.equal(records.some(({ method }) => method === 'session/prompt'), false);
  });
}

test('D1-S3 an RPC error leaves the persistent parent locked out of continuation', async (t) => {
  const { session, records, resumeFailures } = createFakeSdkHarness(t, {
    prefix: 'd1-resume-rpc-', parentSessionId: PARENT,
  });
  resumeFailures.add(PARENT);
  await assert.rejects(session.resumeForContinuation(PARENT), { kind: 'rpc', message: /fixture resume failure/u });
  assert.equal(session.currentSessionId, PARENT);
  assert.equal((await session.askContinuation('不得发送')).resumed, false);
  assert.equal(records.some(({ method }) => method === 'session/prompt'), false);
});

const CHILD = 'child-uuid-1';
const NAME = 'agent-1';

function beginTurn(router: TurnRouter, turn: number): void {
  router.beginAsk(turn);
  void router.armForeground(null, '查证结果');
  router.noteTurnStart(turn, 1);
}

function catalog(router: TurnRouter, childId = CHILD, name = NAME, sessionId = PARENT): void {
  router.observeHostFact({ type: 'subagent/catalog', data: { childId, name } }, sessionId, sessionId, 1);
}

function recordReport(router: TurnRouter, turn: number, entries: readonly { speech: string; source_ids: string[] }[]): void {
  const callId = 'voice-report-' + turn;
  router.observeStructuredReport('tool/call', {
    turn, callId, name: 'voice_report', arguments: JSON.stringify({ entries }),
  });
  assert.equal(router.observeStructuredReport('tool/result', {
    turn, message: { toolCallId: callId }, meta: { kind: 'voice_report', ok: true, entries },
  }), true);
}

test('D1-S4 voice_report trims, resolves and deduplicates names against registered targets', () => {
  const router = new TurnRouter();
  beginTurn(router, 1);
  catalog(router);
  recordReport(router, 1, [
    { speech: '按名称', source_ids: [' ' + NAME + ' '] },
    { speech: '混合来源', source_ids: [NAME, CHILD] },
    { speech: '未知名称', source_ids: ['agent-ghost'] },
  ]);
  assert.deepEqual(router.view().reportItems, [
    { speech: '按名称', targetIds: [CHILD] },
    { speech: '混合来源', targetIds: [CHILD] },
    { speech: '未知名称' },
  ]);
});

test('D1-S4 voice_report drops ambiguous names and preserves unique names and canonical child IDs', () => {
  const router = new TurnRouter();
  beginTurn(router, 1);
  catalog(router, 'child-a', 'lookup');
  catalog(router, 'child-b', 'lookup');
  catalog(router, 'child-c', 'unique-lookup');
  recordReport(router, 1, [
    { speech: '重名来源', source_ids: ['lookup'] },
    { speech: '唯一来源', source_ids: ['unique-lookup'] },
    { speech: '规范编号', source_ids: ['child-a', 'child-b'] },
    { speech: '混合来源', source_ids: ['lookup', 'child-a'] },
  ]);
  assert.deepEqual(router.view().reportItems, [
    { speech: '重名来源' },
    { speech: '唯一来源', targetIds: ['child-c'] },
    { speech: '规范编号', targetIds: ['child-a', 'child-b'] },
    { speech: '混合来源', targetIds: ['child-a'] },
  ]);
});

test('D1-S4 a late catalog resolves the foreground report at turn end', () => {
  const router = new TurnRouter();
  beginTurn(router, 1);
  recordReport(router, 1, [{ speech: '天气已核实', source_ids: ['weather-agent'] }]);
  catalog(router, 'child-late', 'weather-agent');
  router.noteTurnEnd(1, {}, false);
  assert.deepEqual(router.view().reportItems, [{ speech: '天气已核实', targetIds: ['child-late'] }]);
});

test('D1-S4 a late catalog resolves a detached report when its lease settles', () => {
  const router = new TurnRouter();
  beginTurn(router, 1);
  router.observeHostFact({ type: 'subagent/catalog', data: { childId: 'child-late' } }, PARENT, PARENT, 1);
  router.detachTurn(undefined, true);
  assert.ok(router.view().detachedLease);
  recordReport(router, 1, [{ speech: '天气已核实', source_ids: ['weather-agent'] }]);
  catalog(router, 'child-late', 'weather-agent');
  const effects = router.noteTurnEnd(1, { reason: { kind: 'completed' } }, true);
  assert.deepEqual(effects.find((effect) => effect.type === 'announce'), {
    type: 'announce',
    text: '天气已核实',
    reportItems: [{ speech: '天气已核实', targetIds: ['child-late'] }],
  });
});

for (const tool of ['send_message', 'interrupt_agent'] as const) {
  test('D1-S4 ' + tool + ' resolves arguments.agent to the canonical childId', () => {
    const router = new TurnRouter();
    beginTurn(router, 1);
    catalog(router);
    router.noteTurnEnd(1, {}, false);
    router.finishForeground();

    beginTurn(router, 2);
    assert.deepEqual(router.readAsyncDispatches(), [], 'the previous catalog must not count as a current dispatch');
    router.observeToolReceipt('tool/call', {
      turn: 2, callId: 'control', name: tool,
      arguments: JSON.stringify(tool === 'send_message' ? { agent: NAME, message: '请继续查证' } : { agent: NAME }),
    });
    router.observeToolReceipt('tool/result', { turn: 2, accepted: true, message: { toolCallId: 'control' } });

    assert.deepEqual(router.readToolReceipts(), [
      { callId: 'control', name: tool, targetId: CHILD, resultObserved: true, accepted: true },
    ]);
    assert.deepEqual(router.readAsyncDispatches(), tool === 'send_message'
      ? [{ targetId: CHILD, childId: CHILD, kind: 'continuable_subagent' }]
      : []);
  });

  test('D1-S4 ' + tool + ' leaves a duplicate catalog name unattributed', () => {
    const router = new TurnRouter();
    beginTurn(router, 1);
    catalog(router, 'child-a', 'lookup');
    catalog(router, 'child-b', 'lookup');
    router.noteTurnEnd(1, {}, false);
    router.finishForeground();

    beginTurn(router, 2);
    router.observeToolReceipt('tool/call', {
      turn: 2, callId: 'ambiguous', name: tool,
      arguments: JSON.stringify(tool === 'send_message' ? { agent: 'lookup', message: '继续查证' } : { agent: 'lookup' }),
    });
    router.observeToolReceipt('tool/result', { turn: 2, accepted: true, message: { toolCallId: 'ambiguous' } });

    assert.deepEqual(router.readToolReceipts(), [
      { callId: 'ambiguous', name: tool, resultObserved: true, accepted: true },
    ]);
    assert.deepEqual(router.readAsyncDispatches(), []);
  });

  test('D1-S4 ' + tool + ' preserves canonical targets in tool calls and results', () => {
    const router = new TurnRouter();
    beginTurn(router, 1);
    catalog(router, 'child-a', 'original-name');
    catalog(router, 'child-b', 'child-a');
    router.noteTurnEnd(1, {}, false);
    router.finishForeground();

    beginTurn(router, 2);
    router.observeToolReceipt('tool/call', {
      turn: 2, callId: 'explicit-call', name: tool, targetId: 'child-a',
      arguments: JSON.stringify({ agent: 'child-b' }),
    });
    router.observeToolReceipt('tool/result', {
      turn: 2, accepted: true, message: { toolCallId: 'explicit-call' },
    });
    router.observeToolReceipt('tool/call', { turn: 2, callId: 'explicit-result', name: tool });
    router.observeToolReceipt('tool/result', {
      turn: 2, accepted: true, message: { toolCallId: 'explicit-result', targetId: 'child-a' },
    });
    router.observeToolReceipt('tool/call', {
      turn: 2, callId: 'canonical-argument', name: tool, arguments: JSON.stringify({ agent: 'child-a' }),
    });
    router.observeToolReceipt('tool/result', {
      turn: 2, accepted: true, message: { toolCallId: 'canonical-argument' },
    });

    assert.deepEqual(router.readToolReceipts(), ['explicit-call', 'explicit-result', 'canonical-argument'].map((callId) => ({
      callId, name: tool, targetId: 'child-a', resultObserved: true, accepted: true,
    })));
    assert.deepEqual(router.readAsyncDispatches(), tool === 'send_message'
      ? [{ targetId: 'child-a', childId: 'child-a', kind: 'continuable_subagent' }]
      : []);
  });
}

test('D1-S4 the session reset clears router aliases even if the same childId is registered again', (t) => {
  const { session } = createFakeSdkHarness(t, { prefix: 'd1-alias-reset-' });
  const router = Reflect.get(session, 'router') as TurnRouter;
  beginTurn(router, 1);
  catalog(router);
  session.reset();

  beginTurn(router, 2);
  catalog(router, CHILD, 'agent-new', 'd1-new-parent');
  recordReport(router, 2, [
    { speech: '旧会话名称', source_ids: [NAME] },
    { speech: '新会话名称', source_ids: ['agent-new'] },
  ]);
  assert.deepEqual(router.view().reportItems, [
    { speech: '旧会话名称' },
    { speech: '新会话名称', targetIds: [CHILD] },
  ]);
});

test('D1-S4 TaskBoard uses finishedAt to age a settled job and its recent window', () => {
  let now = 45_000;
  const board = new TaskBoard(() => PARENT, () => now);
  board.observe(PARENT, 'job/registered', { jobId: 'job-a', kind: 'build', label: '编译', startedAt: 30_000 });
  board.observe(PARENT, 'job/settled', { jobId: 'job-a', finishedAt: 40_000 });
  assert.deepEqual(board.runningJobs(), []);
  assert.match(board.describe(), /刚结束 build「编译」（5 秒前）/u);
  now = 160_001;
  assert.doesNotMatch(board.describe(), /「编译」/u);
});

test('D1-S4 TaskBoard keeps the catalog name with its childId', () => {
  const board = new TaskBoard(() => PARENT, () => 45_000);
  board.observe(PARENT, 'subagent/catalog', { childId: CHILD, name: NAME, label: '查证', childCreatedAt: 42_000 });
  const children = Reflect.get(board, 'children') as ReadonlyMap<string, ChildFact & { name?: string }>;
  assert.equal(children.get(CHILD)?.name, NAME);
});

const cancellationMarkers = [
  { code: 'ABORTED' },
  { code: 'ABORTED_BEFORE_DISPATCH' },
  { code: 'ABORT_ERR' },
  { code: 'TURN_ABORTED' },
  { name: 'AbortError' },
] as const;

const wrappedCancellation = new Error('wrapped', { cause: { code: 'ABORTED_BEFORE_DISPATCH' } });
const rateLimitedCancellation = { code: 'ABORTED', cause: { status: 429 } };
const hostileCancellationFields = {
  message: 'host tool failed',
  get name(): never { throw new Error('hostile name getter'); },
  get code(): never { throw new Error('hostile code getter'); },
};

for (const marker of cancellationMarkers) {
  const label = 'code' in marker ? marker.code : marker.name;
  test('D1-S5 classifyBackendError treats ' + label + ' as cancelled', () => {
    const message = label === 'ABORTED' || label === 'ABORTED_BEFORE_DISPATCH'
      ? 'The preceding tool call timed out'
      : 'Tool execution ended';
    assert.equal(classifyBackendError(Object.assign(new Error(message), marker)).category, 'cancelled');
  });

  test('D1-S5 isAbortBackendError recognizes ' + label, () => {
    assert.equal(isAbortBackendError(marker), true);
  });
}

test('D1-S5 isAbortBackendError recognizes cancellation in an Error cause', () => {
  assert.equal(classifyBackendError(wrappedCancellation).category, 'cancelled');
  assert.equal(isAbortBackendError(wrappedCancellation), true);
});

for (const [category, error] of [
  ['rate_limit', rateLimitedCancellation],
  ['upstream_unavailable', { cause: { status: 503 }, code: 'ABORTED' }],
] as const) {
  test('D1-S5 isAbortBackendError respects higher-priority ' + category, () => {
    assert.equal(classifyBackendError(error).category, category);
    assert.equal(isAbortBackendError(error), false);
  });
}

test('D1-S5 isAbortBackendError safely ignores throwing name and code getters', () => {
  assert.equal(isAbortBackendError(hostileCancellationFields), false);
});

for (const [label, error, state] of [
  ...cancellationMarkers.map((marker) => [
    'code' in marker ? marker.code : marker.name,
    Object.assign(new Error('tool execution ended'), marker),
    'cancelled',
  ] as const),
  ['wrapped cancellation', wrappedCancellation, 'cancelled'],
  ['higher-priority rate limit', rateLimitedCancellation, 'failed'],
  ['hostile error getters', hostileCancellationFields, 'failed'],
] as const) {
  test('D1-S5 BackgroundTaskBus settles ' + label + ' as ' + state, async (t) => {
    const ledger = new InMemoryBackgroundTaskLedgerV2();
    const reports: unknown[] = [];
    const bus = new BackgroundTaskBus({
      ledger,
      clock: new VirtualClock(),
      runner: { async execute() { throw error; } },
      onReport: (report) => reports.push(report),
      log: () => {},
    });
    t.after(() => bus.dispose());
    const { taskId, attemptId } = bus.dispatch({ query: '查证资料', source: 'tool_call' });
    await setImmediate();
    const attempt = ledger.get(taskId)?.attempts.find((entry) => entry.attemptId === attemptId);
    assert.equal(attempt?.state, state);
    assert.equal(bus.activeCount(), 0);
    if (state === 'cancelled') assert.deepEqual(reports, []);
  });
}

const OLD_FORK = [
  '\t\t\tcase "session/fork": {',
  '\t\t\t\tconst observed = await this.ctx.get("sessionQuery").observeSession(params.sessionId);',
  '\t\t\t\tconst { buildForkSeed } = await import("@deepseek-ai/dsh-session/fork");',
  '\t\t\t\tconst seed = buildForkSeed(observed.events, params.atSeq);',
  '\t\t\t\tconst forked = await this.ctx.agents.create({ sessionId: "legacy-child", seed });',
  '\t\t\t\tthis.sessions.set("legacy-child", { handle: forked, failure: void 0 });',
  '\t\t\t\treturn { sessionId: "legacy-child" };',
  '\t\t\t}',
].join('\n');

const OLD_CANCEL = [
  '\t\t\tcase "session/cancel": {',
  '\t\t\t\tconst { sessionId, childIds, jobIds } = params;',
  '\t\t\t\tconst subagents = this.ctx.get("subagents");',
  '\t\t\t\tconst interruptedChildren = [];',
  '\t\t\t\tfor (const childId of childIds ?? []) {',
  '\t\t\t\t\tawait subagents.interrupt(childId, { kind: "user", parentSessionId: sessionId });',
  '\t\t\t\t\tinterruptedChildren.push(childId);',
  '\t\t\t\t}',
  '\t\t\t\tconst killedJobs = [];',
  '\t\t\t\tfor (const jobId of jobIds ?? []) {',
  '\t\t\t\t\tawait this.ctx.get("jobs").kill(jobId, sessionId, "cancelled by user");',
  '\t\t\t\t\tkilledJobs.push(jobId);',
  '\t\t\t\t}',
  '\t\t\t\treturn { accepted: true, interruptedChildren, killedJobs };',
  '\t\t\t}',
].join('\n');

const SHUTDOWN_CASE = '\t\t\tcase "shutdown": return this.shutdown();';
const repoRoot = new URL('../', import.meta.url);

function sdkServerFixture(t: TestContext, oldCase?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'd1-patch-sdk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = join(root, 'node_modules', '@deepseek-ai');
  const sessionRoot = join(scope, 'dsh-session');
  mkdirSync(sessionRoot, { recursive: true });
  writeFileSync(join(sessionRoot, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
  writeFileSync(join(sessionRoot, 'index.js'), [
    'export function buildForkSeed(events, endSeq) {',
    '  return { source: "root export", seqs: events.slice(0, endSeq + 1).map((event) => event.seq) };',
    '}',
  ].join('\n'));

  const sdkRoot = join(scope, 'dsh-sdk-jsonrpc-server');
  const file = join(sdkRoot, 'lib', 'index.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(sdkRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(file, [
    'export class JsonRpcServer {',
    '  constructor(ctx, sessions) { this.ctx = ctx; this.sessions = sessions; }',
    '  assertLiveAgent(record) { if (!record.handle || record.disposal) throw new Error("not live"); }',
    '  shutdown() { return { shutdown: true }; }',
    '  async handleRequest(method, params) {',
    '    switch (method) {',
    '\t\t\tcase "session/resume": return {};',
    ...(oldCase === undefined ? [] : [oldCase]),
    SHUTDOWN_CASE,
    '      default: throw new Error("unknown method");',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n'));
  return file;
}

const PATCH_SCRIPTS = {
  fork: fileURLToPath(new URL('../scripts/patch-sdk-fork.mjs', import.meta.url)),
  cancel: fileURLToPath(new URL('../scripts/patch-sdk-cancel.mjs', import.meta.url)),
};

function runPatch(kind: keyof typeof PATCH_SCRIPTS, file: string, ...flags: string[]): number {
  try {
    execFileSync(process.execPath, [PATCH_SCRIPTS[kind], ...flags, file], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
    });
    return 0;
  } catch (error) {
    // Exit code 3 is the patch scripts' documented probe result.
    if (flags.includes('--check') && (error as { status?: number }).status === 3) return 3;
    throw error;
  }
}

type SdkFixtureServer = new (
  ctx: { get(name: string): unknown; agents?: { create(args: Record<string, unknown>): Promise<unknown> } },
  sessions: Map<string, unknown>,
) => { handleRequest(method: string, params?: unknown): Promise<unknown> };

async function loadSdkServer(file: string): Promise<SdkFixtureServer> {
  const { JsonRpcServer } = await import(pathToFileURL(file).href) as { JsonRpcServer: SdkFixtureServer };
  return JsonRpcServer;
}

for (const [kind, oldCase] of [['fork', OLD_FORK], ['cancel', OLD_CANCEL]] as const) {
  test('D1-S6 ' + kind + ' check distinguishes fresh and DSH 0.2 fixtures from a DSH 0.3 patch', async (t) => {
    for (const prior of [undefined, oldCase]) {
      await t.test(prior === undefined ? 'fresh file' : 'in-place DSH 0.2 upgrade', async (subtest) => {
        const file = sdkServerFixture(subtest, prior);
        const before = readFileSync(file, 'utf8');
        const originalStatus = runPatch(kind, file, '--check');
        assert.equal(readFileSync(file, 'utf8'), before, '--check must leave the SDK file unchanged');

        assert.equal(runPatch(kind, file), 0);
        const after = readFileSync(file, 'utf8');
        assert.equal(runPatch(kind, file, '--check'), 0);
        assert.equal(runPatch(kind, file), 0);
        assert.equal(readFileSync(file, 'utf8'), after, 'reapplying the installed patch must be idempotent');

        const Server = await loadSdkServer(file);
        const server = new Server({ get: () => undefined }, new Map());
        assert.deepEqual(await server.handleRequest('shutdown'), { shutdown: true });
        assert.deepEqual(await server.handleRequest('session/resume', { sessionId: PARENT }), {});
        assert.equal(originalStatus, 3, 'only the DSH 0.3 patch satisfies --check');
        assert.equal(after.split('case "session/' + kind + '"').length - 1, 1);
        if (prior !== undefined) assert.equal(after.includes(prior), false, 'the DSH 0.2 case must be replaced');
      });
    }
  });
}

for (const legacy of [false, true]) {
  test('D1-S6 fork executes with the root export and disposes its observer after ' + (legacy ? 'upgrade' : 'install'), async (t) => {
    const file = sdkServerFixture(t, legacy ? OLD_FORK : undefined);
    runPatch('fork', file);
    const Server = await loadSdkServer(file);
    const forked = { agent: { session: { id: 'new' } } };
    const sessions = new Map<string, unknown>();
    const requests: Record<string, unknown>[] = [];
    const trace: string[] = [];
    const failure = new Error('agents.create rejected the seed');
    let failCreate = false;
    const server = new Server({
      get(name) {
        if (name !== 'sessionQuery') return undefined;
        return {
          async observeSession(id: string) {
            assert.equal(id, PARENT);
            trace.push('observe');
            return {
              header: { id: 'canonical-parent' },
              events: [{ seq: 0 }, { seq: 1 }, { seq: 2 }],
              [Symbol.dispose]() { trace.push('dispose'); },
            };
          },
        };
      },
      agents: {
        async create(args) {
          trace.push('create');
          requests.push(args);
          if (failCreate) throw failure;
          return forked;
        },
      },
    }, sessions);

    const result = await server.handleRequest('session/fork', { sessionId: PARENT, atSeq: 1 }) as { sessionId: string };
    assert.ok(result.sessionId && result.sessionId !== PARENT);
    const [request] = requests;
    assert.ok(request);
    assert.deepEqual(request.parentSource, { sessionId: 'canonical-parent', endSeq: 1 });
    assert.deepEqual(request.seed, { source: 'root export', seqs: [0, 1] });
    assert.equal(request.sessionId, result.sessionId);
    assert.equal(request.inheritedEventCount, 2);
    assert.deepEqual(sessions.get(result.sessionId), { handle: forked, failure: undefined, disposal: undefined });
    assert.deepEqual(trace.filter((step) => step === 'dispose'), ['dispose']);

    failCreate = true;
    await assert.rejects(server.handleRequest('session/fork', { sessionId: PARENT }), (error) => error === failure);
    assert.deepEqual(requests[1]?.parentSource, { sessionId: 'canonical-parent', endSeq: 2 });
    assert.equal(sessions.size, 1, 'a failed create must not add a session');
    assert.equal(trace.filter((step) => step === 'dispose').length, 2);
  });
}

test('D1-S6 fork returns the registered session when observer disposal throws', async (t) => {
  const file = sdkServerFixture(t);
  runPatch('fork', file);
  const Server = await loadSdkServer(file);
  const sessions = new Map<string, unknown>();
  let createdSessionId: unknown;
  let disposals = 0;
  const forked = { agent: {} };
  const server = new Server({
    get: (name) => name === 'sessionQuery' ? {
      async observeSession() {
        return {
          header: { id: PARENT },
          events: [{ seq: 0 }],
          [Symbol.dispose]() {
            disposals++;
            throw new Error('observer disposal failed');
          },
        };
      },
    } : undefined,
    agents: {
      async create(args) {
        createdSessionId = args.sessionId;
        return forked;
      },
    },
  }, sessions);

  const result = await server.handleRequest('session/fork', { sessionId: PARENT, atSeq: 0 });
  assert.equal(disposals, 1);
  assert.ok(typeof createdSessionId === 'string' && createdSessionId !== '' && createdSessionId !== PARENT);
  assert.deepEqual(result, { sessionId: createdSessionId });
  assert.deepEqual(sessions.get(createdSessionId), { handle: forked, failure: undefined, disposal: undefined });
});

for (const legacy of [false, true]) {
  test('D1-S6 cancel executes DSH 0.3 interruption semantics after ' + (legacy ? 'upgrade' : 'install'), async (t) => {
    const file = sdkServerFixture(t, legacy ? OLD_CANCEL : undefined);
    runPatch('cancel', file);
    const Server = await loadSdkServer(file);
    const calls: unknown[][] = [];
    const services = new Map<string, unknown>();
    const agent = { cancel: (...args: unknown[]) => calls.push(['main', ...args]) };
    const record = { handle: { agent }, failure: undefined, disposal: undefined };
    const server = new Server({ get: (name) => services.get(name) }, new Map([[PARENT, record]]));

    services.set('subagents', {
      async interrupt(childId: string, authority?: { kind: string; agent?: unknown }) {
        calls.push(['interrupt', childId, authority]);
        if (authority?.kind !== 'ancestor' || authority.agent !== record.handle.agent) {
          throw Object.assign(new Error('invalid ancestor authority'), { code: 'UNAUTHORIZED' });
        }
      },
    });
    services.set('jobs', { async kill(...args: unknown[]) { calls.push(['job', ...args]); } });
    const params = { sessionId: PARENT, cancelMain: false, childIds: [CHILD], jobIds: ['job-1'] };
    const accepted = { accepted: true, interruptedChildren: [CHILD], killedJobs: ['job-1'] };
    assert.deepEqual(await server.handleRequest('session/cancel', params), accepted);
    const interrupt = ['interrupt', CHILD, { kind: 'ancestor', agent }];
    assert.deepEqual(calls.slice(), [interrupt, ['job', 'job-1', PARENT, 'cancelled by user']]);

    calls.length = 0;
    services.delete('jobs');
    services.set('jobController', { async kill(...args: unknown[]) { calls.push(['jobController', ...args]); } });
    assert.deepEqual(await server.handleRequest('session/cancel', params), accepted);
    assert.deepEqual(calls, [
      interrupt,
      ['jobController', { sessionId: PARENT, jobId: 'job-1' }],
    ]);
  });
}

test('D1-S6 a live foreign parent cannot interrupt another parent’s child', async (t) => {
  const file = sdkServerFixture(t);
  runPatch('cancel', file);
  const Server = await loadSdkServer(file);
  const owner = { session: { id: 'sess-a' } };
  const other = { session: { id: 'sess-other' } };
  const child = 'child-of-a';
  const seen: { childId: string; authority?: { kind: string; agent?: unknown } }[] = [];
  const interrupted: string[] = [];
  const subagents = {
    async interrupt(childId: string, authority?: { kind: string; agent?: unknown }) {
      seen.push({ childId, ...(authority === undefined ? {} : { authority }) });
      if (childId !== child || authority?.kind !== 'ancestor' || authority.agent !== owner) {
        throw Object.assign(new Error('agent does not own the child'), { code: 'UNAUTHORIZED' });
      }
      interrupted.push(childId);
    },
  };
  const server = new Server({ get: (name) => name === 'subagents' ? subagents : undefined }, new Map([
    [owner.session.id, { handle: { agent: owner } }],
    [other.session.id, { handle: { agent: other } }],
  ]));
  const params = { cancelMain: false, childIds: [child] };

  assert.deepEqual(await server.handleRequest('session/cancel', { sessionId: other.session.id, ...params }), {
    accepted: true, interruptedChildren: [], killedJobs: [],
  });
  assert.deepEqual(interrupted, []);
  assert.deepEqual(seen.map(({ childId, authority }) => [childId, authority?.kind]), [[child, 'ancestor']]);
  assert.equal(seen[0]?.authority?.agent, other);
  assert.deepEqual(await server.handleRequest('session/cancel', { sessionId: owner.session.id, ...params }), {
    accepted: true, interruptedChildren: [child], killedJobs: [],
  });
  assert.deepEqual(interrupted, [child]);
});

for (const [marker, change] of [
  ['missing jobs.kill', (source: string) => source.replaceAll('jobs.kill', 'jobs.stop')],
  ['missing jobController.kill', (source: string) => source.replaceAll('jobController.kill', 'jobController.stop')],
  ['legacy parentSessionId', (source: string) => source.replace(
    'case "session/cancel": {', 'case "session/cancel": {\n\t\t\t\tconst parentSessionId = params?.sessionId;',
  )],
  ['legacy interruptByUser', (source: string) => source.replace(
    'case "session/cancel": {',
    'case "session/cancel": {\n\t\t\t\tconst unsafeInterrupt = this.ctx.get("subagents")?.interruptByUser;',
  )],
] as const) {
  test('D1-S6 cancel --check rejects an installed patch with ' + marker, (t) => {
    const file = sdkServerFixture(t);
    assert.equal(runPatch('cancel', file), 0);
    const installed = readFileSync(file, 'utf8');
    const changed = change(installed);
    assert.notEqual(changed, installed);
    assert.match(changed, /\bkilledJobs\b/u);
    writeFileSync(file, changed, 'utf8');
    assert.equal(runPatch('cancel', file, '--check'), 3);
    assert.equal(readFileSync(file, 'utf8'), changed);
  });
}

function readRepo(path: string): string {
  return readFileSync(new URL(path, repoRoot), 'utf8');
}

function pluginEntry(yaml: string, id: string): string | undefined {
  const lines = yaml.split(/\r?\n/u);
  const index = lines.findIndex((line) => line.replace(/\s+#.*$/u, '').trim() === '- id: ' + id);
  const header = lines[index];
  if (header === undefined) return undefined;
  const indent = header.length - header.trimStart().length;
  const end = lines.findIndex((line, position) => position > index
    && /^\s*-\s/u.test(line) && line.length - line.trimStart().length <= indent);
  return lines.slice(index + 1, end === -1 ? undefined : end).join('\n');
}

function pluginConfig(yaml: string, id: string): string {
  const entry = pluginEntry(yaml, id);
  assert.ok(entry !== undefined, 'missing plugin entry: ' + id);
  const lines = entry.split('\n').filter((line) => /^\s*[^#\s]/u.test(line));
  const index = lines.findIndex((line) => /^\s+config:/u.test(line));
  const config = lines[index]?.match(/^(\s+)config:\s*(\{.*\})?\s*(?:#.*)?$/u);
  assert.ok(config, 'missing config in plugin: ' + id);
  if (config[2] !== undefined) return config[2];
  const indent = config[1]?.length ?? 0;
  const end = lines.findIndex((line, position) => position > index
    && line.length - line.trimStart().length <= indent);
  return lines.slice(index + 1, end === -1 ? undefined : end).join('\n');
}

function assertConfigField(config: string, key: string, value: string): void {
  if (config.startsWith('{')) {
    assert.match(config, new RegExp('(?:\\{|,)\\s*' + key + '\\s*:\\s*' + value + '\\s*(?:,|\\})', 'u'));
    return;
  }
  const body = config.split('\n').filter((line) => /^\s*[^#\s]/u.test(line));
  const indentation = Math.min(...body.map((line) => line.length - line.trimStart().length));
  const fields = body.filter((line) => line.length - line.trimStart().length === indentation)
    .map((line) => line.trim());
  assert.ok(fields.some((line) => new RegExp('^' + key + ':\\s*' + value + '(?:\\s+#.*)?$', 'u').test(line)),
    'missing config field ' + key + ': ' + value);
}

for (const profile of ['mcp/profile.cordis.yml', 'mcp/profile.delegate.cordis.yml']) {
  test('D1-S7 ' + profile + ' configures DSH 0.3 account and subagent plugins', () => {
    const yaml = readRepo(profile);
    const account = pluginConfig(yaml, 'llm-deepseek-account');
    assertConfigField(account, 'reasoningEffort', "(?:off|'off'|\"off\")");
    assertConfigField(account, 'maxTokens', '8192');
    assert.doesNotMatch(account, /(?:^|\n|[{,])\s*["']?models["']?\s*:/u);
    assertConfigField(pluginConfig(yaml, 'tool-subagent-control'), 'interrupt', 'true');
    assertConfigField(pluginConfig(yaml, 'tool-subagent'), 'maxDepth', '1');
  });

  test('D1-S7 ' + profile + ' personaSuffix tells voice_report where to copy source names', () => {
    const suffix = readRepo(profile).match(/^([ \t]*)personaSuffix:[ \t]*\|[-+]?\r?\n((?:\1[ \t]+[^\r\n]*(?:\r?\n|$)|\r?\n)*)/mu)?.[2];
    assert.ok(suffix);
    assert.match(suffix, /\bvoice_report\b/u);
    assert.match(suffix, /\bsource_ids\b/u);
    assertNameGuidance(suffix);
  });
}

test('D1-S7 the delegate profile mounts the voice_report guard and allows realtime MCP', () => {
  const yaml = readRepo('mcp/profile.delegate.cordis.yml');
  const id = 'mcp-subagent-guard';
  const entry = pluginEntry(yaml, id);
  assert.ok(entry, 'delegate profile must mount mcp-subagent-guard');
  assertConfigField(entry, 'name', /(?:'\.\/mcp-subagent-guard\.mjs'|"\.\/mcp-subagent-guard\.mjs"|\.\/mcp-subagent-guard\.mjs)/u.source);

  const config = pluginConfig(yaml, id);
  const lines = config.split('\n').filter((line) => /^\s*[^#\s]/u.test(line));
  const indent = Math.min(...lines.map((line) => line.length - line.trimStart().length));
  const key = lines.findIndex((line) => line.length - line.trimStart().length === indent
    && line.trimStart().startsWith('allowedServers:'));
  const flow = config.startsWith('{')
    ? config.match(/[{,][ \t]*allowedServers:[ \t]*\[([^\]]*)\]/u)?.[1]
    : lines[key]?.match(/allowedServers:[ \t]*\[([^\]]*)\]/u)?.[1];
  const entries = flow?.split(',') ?? [];
  if (flow === undefined && key >= 0) {
    for (const line of lines.slice(key + 1)) {
      const item = line.trimStart().match(/^-[ \t]+(.+)$/u)?.[1];
      if (item === undefined) break;
      entries.push(item);
    }
  }
  const servers = entries.map((value) => value.replace(/\s+#.*$/u, '').trim().replace(/^(['"])(.*)\1$/u, '$2'));
  for (const server of ['camera', 'session', 'memory', 'sessions', 'realtime']) {
    assert.ok(servers.includes(server), 'allowedServers must include ' + server);
  }
});

test('D1-S7 camera enables one level of spawn and fork and registers interruption', () => {
  const yaml = readRepo('mcp/camera.yml');
  assertConfigField(pluginConfig(yaml, 'tool-subagent'), 'maxDepth', '1');
  assertConfigField(pluginConfig(yaml, 'tool-subagent-fork'), 'maxDepth', '1');
  assertConfigField(pluginConfig(yaml, 'tool-subagent-control'), 'interrupt', 'true');
});

test('D1-S7 camera delegate uses control in place of removed tool plugins', () => {
  const yaml = readRepo('mcp/camera.delegate.yml');
  assert.equal(pluginEntry(yaml, 'tool-subagent-list-agents'), undefined);
  assert.equal(pluginEntry(yaml, 'tool-working-directory'), undefined);
  assertConfigField(pluginConfig(yaml, 'tool-subagent-control'), 'interrupt', 'true');
});

test('D1-S7 headless voice_report guidance uses DSH 0.3 names', () => {
  assert.match(VOICE_HEADLESS_PERSONA, /\bvoice_report\b/u);
  assert.match(VOICE_HEADLESS_PERSONA, /\bsource_ids\b/u);
  assertNameGuidance(VOICE_HEADLESS_PERSONA);
});

test('D1-S7 root package targets DSH 0.3 runtime dependencies', () => {
  const pkg = JSON.parse(readRepo('package.json'));
  assert.deepEqual({
    node: pkg.engines?.node,
    cordis: pkg.devDependencies?.['@deepseek-ai/cordis'],
    schemastery: pkg.dependencies?.['@deepseek-ai/schemastery'],
  }, {
    node: '^24.22.3 || >=26.13.1',
    cordis: '^4.2.1',
    schemastery: '^3.20.1',
  });
});

// Workflow files are present in source checkouts and excluded from the runtime deploy manifest.
const githubDir = new URL('.github/', repoRoot);
const workflowSkip = !existsSync(githubDir) && !existsSync(new URL('.git', repoRoot))
  ? 'runtime deployment has no GitHub workflows'
  : false;
for (const workflow of ['ci.yml', 'model-parity.yml']) {
  test('D1-S7 ' + workflow + ' uses Node 24 without a Node 22 target', { skip: workflowSkip }, () => {
    const yaml = readFileSync(new URL('workflows/' + workflow, githubDir), 'utf8');
    const activeYaml = yaml.split(/\r?\n/u).filter((line) => !/^\s*#/u.test(line)).join('\n');
    const targets = [...activeYaml.matchAll(/^\s*(?:-\s*)?(?:node-version|node):\s*([^\r\n#]+)/gmu)]
      .map((match) => match[1]?.trim() ?? '');
    assert.ok(targets.some((target) => /^(?:["'])?24(?:[."'x]|$)/u.test(target)), 'missing Node 24 setup or matrix target');
    assert.ok(targets.every((target) => !/\b22(?:\b|x)/u.test(target)), JSON.stringify(targets));
  });
}
