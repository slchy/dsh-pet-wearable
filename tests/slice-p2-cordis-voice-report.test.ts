import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { EMOTION_LABELS } from '../src/emotion.ts';
import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';

const guard = await import(new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href) as {
  readonly DEFAULT_ALLOWED_MCP_SERVERS: readonly string[];
  readonly SUBAGENT_PERSONA: string;
  readonly VOICE_REPORT_TOOL_NAME: string;
  readonly VOICE_REPORT_EMOTIONS: readonly string[];
  readonly apply: (ctx: unknown, config?: unknown) => void;
  readonly buildExternalMcpCatalogText: (serverNames: unknown, toolNames?: unknown) => string;
  readonly collectExternalMcpTools: (schemas: unknown, config?: unknown) => {
    readonly toolNames: string[];
    readonly serverNames: string[];
  };
  readonly createVoiceReportTool: () => VoiceReportTool;
};

interface VoiceReportTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    readonly render: (args: unknown, value: Record<string, unknown>) => unknown;
    readonly presentationMeta: (args: unknown, value: Record<string, unknown>) => unknown;
  };
  readonly execute: (
    args: unknown,
    exec: { readonly concludeTurn: (...args: unknown[]) => unknown },
  ) => Promise<Record<string, unknown>>;
}

interface MockAgent {
  readonly session: { readonly header: Record<string, unknown> };
  readonly ctx: {
    readonly tools: {
      readonly register: (...args: unknown[]) => unknown;
      readonly restrict: (spec: unknown) => (() => void) | void;
    };
    readonly systemPrompt: {
      readonly section: (spec: unknown) => unknown;
      readonly context: (...args: unknown[]) => unknown;
    };
  };
  readonly registrations: unknown[];
  readonly sections: unknown[];
  readonly contexts: unknown[][];
  readonly restrictions: unknown[];
  readonly released: { count: number };
}

type Listener = (payload: unknown) => void;

function makeEventContext(initialSchemas: unknown[]) {
  let schemas = initialSchemas;
  const listeners = new Map<string, Listener[]>();
  const guards: unknown[] = [];

  const emit = (event: string, payload: unknown): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };

  const makeAgent = (header: Record<string, unknown>): MockAgent => {
    const registrations: unknown[] = [];
    const sections: unknown[] = [];
    const contexts: unknown[][] = [];
    const restrictions: unknown[] = [];
    const released = { count: 0 };
    const agent: MockAgent = {
      session: { header },
      registrations,
      sections,
      contexts,
      restrictions,
      released,
      ctx: {
        tools: {
          register(...args: unknown[]) {
            registrations.push(args);
            return undefined;
          },
          restrict(spec: unknown) {
            restrictions.push(spec);
            assert.ok(restrictions.length <= 10, '同一工具集合不应重复重入 restrict');
            // Cordis may synchronously announce the tool set change while restricting.
            emit('tools/change', { agent });
            return () => { released.count += 1; };
          },
        },
        systemPrompt: {
          section(spec: unknown) {
            sections.push(spec);
            return undefined;
          },
          context(...args: unknown[]) {
            contexts.push(args);
            return undefined;
          },
        },
      },
    };
    return agent;
  };

  const ctx = {
    tools: {
      guard(fn: unknown) {
        guards.push(fn);
        return () => undefined;
      },
      schemas() {
        return schemas;
      },
    },
    on(event: string, listener: Listener) {
      const current = listeners.get(event) ?? [];
      current.push(listener);
      listeners.set(event, current);
      return () => {
        const remaining = (listeners.get(event) ?? []).filter((item) => item !== listener);
        listeners.set(event, remaining);
      };
    },
  };

  return {
    ctx,
    guards,
    emit,
    makeAgent,
    setSchemas(next: unknown[]) { schemas = next; },
  };
}

function schemaName(value: unknown): Record<string, unknown> {
  return { name: value };
}

function findContextResolver(agent: MockAgent): (() => unknown) | undefined {
  for (const args of agent.contexts) {
    for (const value of args) {
      if (typeof value === 'function') return value as () => unknown;
      if (value !== null && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        for (const key of ['resolve', 'content', 'value', 'text', 'render']) {
          if (typeof record[key] === 'function') return record[key] as () => unknown;
        }
      }
    }
  }
  return undefined;
}

function noticeSession(session: DshSession): {
  readonly handleLine: (note: unknown) => void;
  readonly router: TurnRouter;
  openSessionId: string | null;
  onAnnounce: ((text: string) => void) | null;
} {
  return session as unknown as {
    handleLine: (note: unknown) => void;
    router: TurnRouter;
    openSessionId: string | null;
    onAnnounce: ((text: string) => void) | null;
  };
}

function status(session: DshSession, value: string): void {
  noticeSession(session).handleLine({
    method: 'session.status',
    params: { sessionId: 'p2-main-session', status: value },
  });
}

function event(
  session: DshSession,
  seq: number,
  type: string,
  data: Record<string, unknown>,
): void {
  noticeSession(session).handleLine({
    method: 'session.event',
    params: {
      sessionId: 'p2-main-session',
      event: { seq, type, data },
    },
  });
}

function assistantMessage(session: DshSession, seq: number, turn: number, text: string): void {
  event(session, seq, 'assistant/message', {
    turn,
    message: { content: [{ type: 'text', text }] },
  });
}

function voiceCall(session: DshSession, seq: number, turn: number, callId: string, args: unknown): void {
  event(session, seq, 'tool/call', {
    turn,
    callId,
    name: 'voice_report',
    arguments: JSON.stringify(args),
  });
}

function voiceResult(
  session: DshSession,
  seq: number,
  turn: number,
  callId: string,
  result: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): void {
  event(session, seq, 'tool/result', {
    turn,
    message: {
      toolCallId: callId,
      content: [{ type: 'text', text: JSON.stringify(result) }],
    },
    ...extra,
  });
}

function openForeground(router: TurnRouter, turn: number, text = '前台问题'): void {
  void router.armForeground({ no: asTurnNo(turn), gen: asTurnGen(1) }, text);
  router.noteTurnStart(turn, 1);
}

test('P2.1 collectExternalMcpTools 过滤白名单、畸形名和非 MCP 工具并排序去重', () => {
  assert.deepEqual(guard.DEFAULT_ALLOWED_MCP_SERVERS, ['camera', 'session', 'memory', 'sessions']);
  const schemas = [
    { name: 'mcp__zeta__lookup' },
    { name: 'mcp__alpha__search' },
    { name: 'mcp__zeta__lookup' },
    { name: 'mcp__camera__take_photo' },
    { name: 'mcp__session__end_session' },
    { name: 'mcp__memory__remember' },
    { name: 'mcp__sessions__search_sessions' },
    { name: 'mcp__bad space__x' },
    { name: 'mcp__missing_separator' },
    { name: 'subagent' },
    { name: 'bash' },
    { name: 'mcp____empty_server' },
    { name: undefined },
    { id: 'mcp__ignored__because-name-is-absent' },
  ];

  assert.deepEqual(
    guard.collectExternalMcpTools(schemas),
    {
      toolNames: ['mcp__alpha__search', 'mcp__zeta__lookup'],
      serverNames: ['alpha', 'zeta'],
    },
  );
  assert.deepEqual(
    guard.collectExternalMcpTools(schemas, { allowedServers: ['zeta', 'custom', ''] }),
    {
      toolNames: [
        'mcp__alpha__search',
        'mcp__camera__take_photo',
        'mcp__memory__remember',
        'mcp__session__end_session',
        'mcp__sessions__search_sessions',
      ],
      serverNames: ['alpha', 'camera', 'memory', 'session', 'sessions'],
    },
  );
});

test('P2.1 外部 MCP 目录文本为空时为空，非空时列出服务与可选工具并提示 subagent 并发查询', () => {
  assert.equal(guard.buildExternalMcpCatalogText([]), '');
  const text = guard.buildExternalMcpCatalogText(['alpha', 'zeta']);
  assert.ok(text.includes('alpha'));
  assert.ok(text.includes('zeta'));
  assert.match(text, /subagent/iu);
  assert.match(text, /并发/iu);
  assert.equal(text.includes('\n'), false);

  const withTools = guard.buildExternalMcpCatalogText(
    ['alpha', 'zeta'],
    ['mcp__zeta__lookup', 'mcp__alpha__search'],
  );
  assert.ok(withTools.includes('mcp__alpha__search'));
  assert.ok(withTools.includes('mcp__zeta__lookup'));
  assert.doesNotMatch(withTools, /\[ASYNC\]/u);
  assert.equal(withTools.includes('\n'), false);
});

test('P2.1 SUBAGENT_PERSONA 指示专用 MCP 为权威真源且不调用 send_message', () => {
  assert.equal(typeof guard.SUBAGENT_PERSONA, 'string');
  assert.ok(guard.SUBAGENT_PERSONA.trim().length > 0);
  assert.match(guard.SUBAGENT_PERSONA, /优先调用[\s\S]{0,40}mcp__\*/iu);
  assert.match(guard.SUBAGENT_PERSONA, /权威|直接采信/iu);
  assert.match(guard.SUBAGENT_PERSONA, /直接返回[\s\S]{0,30}原子事实/iu);
  assert.match(guard.SUBAGENT_PERSONA, /明确结果/iu);
  assert.match(guard.SUBAGENT_PERSONA, /web_search/iu);
  assert.match(guard.SUBAGENT_PERSONA, /web_fetch/iu);
  assert.match(guard.SUBAGENT_PERSONA, /不要[\s\S]{0,40}(?:循环|反复)[\s\S]{0,40}(?:web_search|web_fetch)/iu);
  assert.match(guard.SUBAGENT_PERSONA, /覆盖[\s\S]{0,20}专用工具[\s\S]{0,12}(?:结果|结论)/iu);
  assert.match(guard.SUBAGENT_PERSONA, /(?:不要|严禁|禁止)[\s\S]{0,20}send_message/iu);
});

test('P2.1 Cordis 主会话动态守卫、目录上下文和生命周期释放', () => {
  const initial = [schemaName('mcp__zeta__lookup'), schemaName('mcp__camera__take_photo')];
  const harness = makeEventContext(initial);
  guard.apply(harness.ctx, { allowedServers: ['camera', 'session'] });
  assert.equal(harness.guards.length, 1);

  const root = harness.makeAgent({});
  const forkRoot = harness.makeAgent({ parentSession: 'root', isSeeded: true, delegationDepth: 0 });
  const ordinaryChildren = [
    harness.makeAgent({ origin: 'subagent' }),
    harness.makeAgent({ delegationDepth: 1 }),
  ];
  const forkChild = harness.makeAgent({ origin: 'subagent', delegationDepth: 1, isSeeded: true });

  harness.emit('agent/created', { agent: root });
  harness.emit('agent/created', { agent: forkRoot });
  for (const child of ordinaryChildren) harness.emit('agent/created', { agent: child });
  harness.emit('agent/created', { agent: forkChild });

  for (const agent of [root, forkRoot]) {
    assert.equal(agent.registrations.length, 1, '根会话必须注册 voice_report');
    const registration = agent.registrations[0] as unknown[];
    assert.ok(registration.some((value) => value !== null && typeof value === 'object' && (value as Record<string, unknown>).name === 'voice_report'));
    assert.ok(agent.contexts.some((args) => args.some((value) => value === 'voice-external-mcp-catalog' || (value !== null && typeof value === 'object' && (value as Record<string, unknown>).name === 'voice-external-mcp-catalog'))));
    assert.deepEqual(agent.restrictions, [{ deny: ['mcp__zeta__lookup'] }]);
    assert.deepEqual(agent.sections, [], '根会话（含分叉根会话）不应遮蔽人设');
  }
  for (const child of ordinaryChildren) {
    assert.equal(child.registrations.length, 0);
    assert.equal(child.contexts.length, 0);
    assert.equal(child.restrictions.length, 0);
    assert.deepEqual(child.sections, [
      { name: 'deployment:persona-prefix', order: 0, text: guard.SUBAGENT_PERSONA, interpolate: false },
      { name: 'deployment:persona-suffix', order: 10200, text: '', interpolate: false },
    ]);
  }
  assert.equal(forkChild.registrations.length, 0);
  assert.equal(forkChild.contexts.length, 0);
  assert.equal(forkChild.restrictions.length, 0);
  assert.deepEqual(forkChild.sections, [], '分叉子代理不应改变共享 KV 前缀');

  const catalog = findContextResolver(root);
  assert.ok(catalog, '目录上下文必须提供动态解析器');
  assert.match(String(catalog?.()), /zeta/iu);
  assert.match(String(catalog?.()), /mcp__zeta__lookup/u);

  harness.setSchemas([
    { name: 'mcp__zeta__lookup' },
    { name: 'mcp__alpha__search' },
  ]);
  harness.emit('tools/change', { agent: root });
  assert.deepEqual(root.restrictions, [
    { deny: ['mcp__zeta__lookup'] },
    { deny: ['mcp__alpha__search', 'mcp__zeta__lookup'] },
  ]);
  assert.equal(root.released.count, 1);
  const updatedCatalog = String(catalog?.());
  assert.match(updatedCatalog, /alpha/iu);
  assert.match(updatedCatalog, /zeta/iu);

  // restrict() itself synchronously emitted tools/change. The same deny set must not recurse.
  assert.equal(root.restrictions.length, 2);
  harness.setSchemas([{ name: 'mcp__camera__take_photo' }]);
  harness.emit('tools/change', { agent: root });
  assert.equal(root.restrictions.length, 2);
  assert.equal(root.released.count, 2);
  assert.equal(catalog?.(), '');

  harness.setSchemas([{ name: 'mcp__new__tool' }]);
  harness.emit('tools/change', { agent: root });
  assert.deepEqual(root.restrictions[2], { deny: ['mcp__new__tool'] });
  harness.emit('agent/disposed', { agent: root });
  assert.equal(root.released.count, 3);
  harness.setSchemas([schemaName('mcp__late__tool')]);
  harness.emit('tools/change', { agent: root });
  assert.equal(root.restrictions.length, 3, '释放后不应再触碰旧会话');
  assert.equal(root.released.count, 3);
});

test('P2.1 无外部 MCP 时主会话注册工具和目录但绝不 restrict 空集合', () => {
  const harness = makeEventContext([
    { name: 'mcp__camera__take_photo' },
    { name: 'mcp__session__end_session' },
    { name: 'subagent' },
  ]);
  guard.apply(harness.ctx);
  const root = harness.makeAgent({});
  harness.emit('agent/created', { agent: root });
  assert.equal(root.registrations.length, 1);
  assert.equal(root.contexts.length, 1);
  assert.equal(root.restrictions.length, 0);
});

test('P2.2 createVoiceReportTool 提供严格 schema、规范化参数并 concludeTurn 一次', async () => {
  const tool = guard.createVoiceReportTool();
  assert.equal(tool.name, 'voice_report');
  assert.equal(tool.name, guard.VOICE_REPORT_TOOL_NAME);
  assert.deepEqual(guard.VOICE_REPORT_EMOTIONS, Object.values(EMOTION_LABELS));

  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.parameters.additionalProperties, false);
  const properties = tool.parameters.properties as Record<string, Record<string, unknown>>;
  assert.equal(properties.items?.type, 'array');
  assert.equal(properties.items?.items && (properties.items.items as Record<string, unknown>).type, 'string');
  assert.deepEqual(properties.emotion?.enum, [...guard.VOICE_REPORT_EMOTIONS]);
  assert.equal((tool.parameters.required as readonly string[] | undefined)?.includes('items') ?? false, false);

  assert.equal(tool.output.schema.type, 'object');

  const concluded: unknown[][] = [];
  const value = await tool.execute({
    items: ['  第一项  ', '\t', '第二项\n'],
    emotion: '开心',
    canonical_user: '  原意一\n原意二  ',
    needs_confirm: '  请确认  ',
  }, { concludeTurn(...args: unknown[]) { concluded.push(args); } });
  assert.deepEqual(value, {
    ok: true,
    items: ['第一项', '第二项'],
    emotion: '开心',
    canonical_user: '原意一 原意二',
    needs_confirm: '请确认',
  });
  assert.equal(concluded.length, 1);
  const rendered = tool.output.render({}, value) as Array<Record<string, unknown>>;
  assert.deepEqual(rendered, [{ type: 'text', text: JSON.stringify(value) }]);
  assert.deepEqual(tool.output.presentationMeta({}, value), { kind: 'voice_report', ...value });
});

test('P2.2 voice_report 非法参数在 concludeTurn 前失败', async () => {
  const tool = guard.createVoiceReportTool();
  const cases: unknown[] = [
    {},
    { items: '不是数组' },
    { items: [] },
    { items: [' ', '\n\t'] },
    { items: ['正常', 7] },
    { items: ['正常'], emotion: '未知' },
  ];
  for (const args of cases) {
    let calls = 0;
    await assert.rejects(async () => tool.execute(args, { concludeTurn() { calls += 1; } }));
    assert.equal(calls, 0, JSON.stringify(args));
  }
});

test('P2.3 前台结构化 voice_report 覆盖自由文本并锁存到本轮结束', () => {
  const router = new TurnRouter();
  openForeground(router, 1);
  assert.equal(router.acceptAssistantText({ turn: 1 }, '先发出的自语'), true);
  router.observeStructuredReport('tool/call', {
    turn: 1,
    callId: 'call-1',
    name: 'voice_report',
  });
  assert.equal(router.observeStructuredReport('tool/result', {
    turn: 1,
    message: { toolCallId: 'call-1' },
    meta: {
      kind: 'voice_report',
      ok: true,
      items: ['条目一', '确认句'],
      emotion: '开心',
      canonical_user: '查天气',
      needs_confirm: '确认句',
    },
  }), true);
  assert.equal(router.view().assistantText, '[开心][原意: 查天气]\n条目一\n确认句');
  router.acceptAssistantText({ turn: 1 }, '迟到的自由文本');
  assert.equal(router.view().assistantText, '[开心][原意: 查天气]\n条目一\n确认句');
  router.noteTurnEnd(1, {}, false);
  router.finishForeground();
  router.beginAsk(1);
  openForeground(router, 2);
  router.acceptAssistantText({ turn: 2 }, '普通新轮回复');
  assert.equal(router.view().assistantText, '普通新轮回复');
});

test('P2.3 data.meta 缺失时按匹配 voice_report tool/call 的 JSON 文本回退', () => {
  const router = new TurnRouter();
  openForeground(router, 2);
  router.acceptAssistantText({ turn: 2 }, '中间自语');
  router.observeStructuredReport('tool/call', {
    turn: 2,
    callId: 'call-fallback',
    name: 'voice_report',
  });
  assert.equal(router.observeStructuredReport('tool/result', {
    turn: 2,
    message: {
      toolCallId: 'call-fallback',
      content: [{
        type: 'text',
        text: JSON.stringify({ ok: true, items: ['回退条目'], emotion: '平静' }),
      }],
    },
  }), true);
  assert.equal(router.view().assistantText, '[平静]回退条目');
});

test('P2.3 汇报追加尚未包含的确认句，meta 优先于 JSON 文本', () => {
  const router = new TurnRouter();
  openForeground(router, 5);
  router.acceptAssistantText({ turn: 5 }, '中间自语');
  router.observeStructuredReport('tool/call', { turn: 5, callId: 'call-meta', name: 'voice_report' });
  router.observeStructuredReport('tool/result', {
    turn: 5,
    message: {
      toolCallId: 'call-meta',
      content: [{ type: 'text', text: JSON.stringify({ ok: true, items: ['不应采用'] }) }],
    },
    meta: {
      kind: 'voice_report', ok: true, items: ['条目一', '条目二'],
      emotion: '开心', canonical_user: '核对原意', needs_confirm: '请确认',
    },
  });
  assert.equal(router.view().assistantText, '[开心][原意: 核对原意]\n条目一\n条目二\n请确认');
});

test('P2.3 JSON 回退必须匹配本轮 voice_report 的 callId', () => {
  const router = new TurnRouter();
  openForeground(router, 6);
  router.acceptAssistantText({ turn: 6 }, '已有正文');
  router.observeStructuredReport('tool/call', { turn: 6, callId: 'other', name: 'web_search' });
  router.observeStructuredReport('tool/call', { turn: 6, callId: 'report', name: 'voice_report' });
  for (const callId of ['other', 'missing']) {
    router.observeStructuredReport('tool/result', {
      turn: 6,
      message: { toolCallId: callId, content: [{ type: 'text', text: '{"ok":true,"items":["误认结果"]}' }] },
    });
    assert.equal(router.view().assistantText, '已有正文');
  }
});

test('P2.3 错误或非法 voice_report 结果不污染已有正文', () => {
  const router = new TurnRouter();
  openForeground(router, 3);
  router.acceptAssistantText({ turn: 3 }, '已有正文');
  router.observeStructuredReport('tool/call', { turn: 3, callId: 'bad-1', name: 'voice_report' });
  for (const result of [
    { turn: 3, message: { toolCallId: 'bad-1' }, isError: true, meta: { kind: 'voice_report', ok: true, items: ['错误'] } },
    { turn: 3, message: { toolCallId: 'bad-1', isError: true }, meta: { kind: 'voice_report', ok: true, items: ['错误'] } },
    { turn: 3, message: { toolCallId: 'bad-1' }, error: { message: 'failed' }, meta: { kind: 'voice_report', ok: true, items: ['错误'] } },
    { turn: 3, message: { toolCallId: 'bad-1' }, meta: { kind: 'voice_report', ok: true, items: [] } },
    { turn: 3, message: { toolCallId: 'bad-1' }, meta: { kind: 'voice_report', ok: true, items: ['正常', 3] } },
    { turn: 3, message: { toolCallId: 'bad-1' }, meta: { kind: 'voice_report', ok: true, items: '不是数组' } },
  ]) {
    assert.equal(router.observeStructuredReport('tool/result', result), false);
    assert.equal(router.view().assistantText, '已有正文');
  }

});

test('P2.3 DshSession 前台轮分发 tool/result 并保护结构化正文', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slice-p2-'));
  const session = new DshSession({
    workDir: dir,
    sessionFile: join(dir, 'session-p2-test.json'),
    log: () => {},
  });
  t.after(() => {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const internal = noticeSession(session);
  internal.openSessionId = 'p2-main-session';
  void internal.router.armForeground(null, '前台问题');
  event(session, 30, 'turn/start', { turn: 30 });
  assistantMessage(session, 31, 30, '前台自语');
  voiceCall(session, 32, 30, 'foreground-call', {});
  voiceResult(session, 33, 30, 'foreground-call', { ok: true, items: ['前台结果'] }, {
    meta: { kind: 'voice_report', ok: true, items: ['前台结果'], needs_confirm: '请确认' },
  });
  assistantMessage(session, 34, 30, '迟到自语');
  assert.equal(internal.router.readAssistantText(), '前台结果\n请确认');
  event(session, 35, 'turn/end', { turn: 30, reason: { kind: 'completed' } });
  status(session, 'idle');
  session.stop();
});

test('P2.3 DshSession 自发轮以结构化汇报为权威，后续自由文本不能覆盖', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slice-p2-'));
  {
    const session = new DshSession({
      workDir: dir,
      sessionFile: join(dir, 'session-p2-test.json'),
      log: () => {},
    });
    t.after(() => {
      session.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    const internal = noticeSession(session);
    internal.openSessionId = 'p2-main-session';
    const announcements: string[] = [];
    internal.onAnnounce = (text) => { announcements.push(text); };

    status(session, 'running');
    event(session, 1, 'turn/start', { turn: 10 });
    assistantMessage(session, 2, 10, '自发中间自语');
    voiceCall(session, 3, 10, 'call-self', { items: ['核实后的事实'], emotion: '得意' });
    voiceResult(session, 3, 10, 'call-self', { ok: true, items: ['错误结果'] }, {
      isError: true,
      meta: { kind: 'voice_report', ok: true, items: ['错误结果'] },
    });
    assert.equal(internal.router.readAssistantText(), '自发中间自语');
    voiceResult(session, 4, 10, 'call-self', {
      ok: true,
      items: ['核实后的事实', '请确认'],
      emotion: '得意',
      canonical_user: '用户原话',
      needs_confirm: '请确认',
    }, {
      meta: {
        kind: 'voice_report',
        ok: true,
        items: ['核实后的事实', '请确认'],
        emotion: '得意',
        canonical_user: '用户原话',
        needs_confirm: '请确认',
      },
    });
    assistantMessage(session, 5, 10, '迟到自由文本');
    event(session, 6, 'turn/end', { turn: 10, reason: { kind: 'completed' } });
    status(session, 'idle');
    assert.deepEqual(announcements, ['[得意][原意: 用户原话]\n核实后的事实\n请确认']);

    status(session, 'running');
    event(session, 7, 'turn/start', { turn: 11 });
    assistantMessage(session, 8, 11, '普通新一轮回复');
    event(session, 9, 'turn/end', { turn: 11, reason: { kind: 'completed' } });
    status(session, 'idle');
    assert.deepEqual(announcements, [
      '[得意][原意: 用户原话]\n核实后的事实\n请确认',
      '普通新一轮回复',
    ]);
    session.stop();
  }
});

test('P2.3 DshSession 自发轮支持无 meta 的 JSON 回退', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slice-p2-'));
  {
    const session = new DshSession({ workDir: dir, sessionFile: join(dir, 'session-p2-test.json'), log: () => {} });
    t.after(() => {
      session.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    const internal = noticeSession(session);
    internal.openSessionId = 'p2-main-session';
    const announcements: string[] = [];
    internal.onAnnounce = (text) => { announcements.push(text); };
    status(session, 'running');
    event(session, 20, 'turn/start', { turn: 20 });
    assistantMessage(session, 21, 20, '元评论');
    voiceCall(session, 22, 20, 'call-json', {});
    voiceResult(session, 23, 20, 'call-json', { ok: true, items: ['回退事实'], emotion: '平静' });
    assistantMessage(session, 24, 20, '不可覆盖');
    event(session, 25, 'turn/end', { turn: 20, reason: { kind: 'completed' } });
    status(session, 'idle');
    assert.deepEqual(announcements, ['[平静]回退事实']);
    session.stop();
  }
});

test('P2.3 放手租约收到匹配轮号 voice_report 后回注结构化汇报并按流程播报', () => {
  const router = new TurnRouter();
  openForeground(router, 30, '放手问题');
  router.acceptAssistantText({ turn: 30 }, '旧的自由文本');
  assert.deepEqual(router.detachTurn({ no: asTurnNo(30), gen: asTurnGen(1) }, true), []);
  router.observeStructuredReport('tool/call', { turn: 30, callId: 'call-detached', name: 'voice_report' });
  assert.equal(router.observeStructuredReport('tool/result', {
    turn: 30,
    message: { toolCallId: 'call-detached' },
    meta: { kind: 'voice_report', ok: true, items: ['放手结论'], canonical_user: '放手原意' },
  }), true);
  assert.equal(router.view().detachedLease?.text, '[原意: 放手原意]\n放手结论');
  const effects = router.noteTurnEnd(30, { reason: { kind: 'completed' } }, true);
  const detached = effects.find((effect) => effect.type === 'detached-answer');
  assert.deepEqual(detached, {
    type: 'detached-answer',
    userText: '放手问题',
    answer: '[原意: 放手原意]\n放手结论',
    spoken: true,
  });
  assert.ok(effects.some((effect) => effect.type === 'announce' && effect.text === '[原意: 放手原意]\n放手结论'));
});

test('P2.4 profile 只配置一个通用 tool-subagent 并要求 voice_report 汇报', () => {
  const profile = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const sections = profile.split(/\n(?=- )/u).filter((section) => section.trim() !== '');
  const compactionIndex = sections.findIndex((section) => section.includes('- id: compaction-basic'));
  const subagentIndex = sections.findIndex((section) => section.includes('- id: tool-subagent'));
  const systemIndex = sections.findIndex((section) => section.includes('- id: system-prompt'));
  assert.ok(compactionIndex >= 0);
  assert.ok(subagentIndex > compactionIndex && subagentIndex < systemIndex);
  const block = sections[subagentIndex] ?? '';
  assert.match(block, /provider:\s*spawn/u);
  assert.match(block, /toolName:\s*subagent/u);
  assert.match(block, /agentOptions:\s*\n\s+reasoningEffort:\s*(?:off|low|high|max)\b/u);
  assert.doesNotMatch(block, /thinking:\s*disabled/u);
  for (const forbidden of ['persona', 'toolFilter', 'backgroundMode']) {
    assert.doesNotMatch(block, new RegExp(`^\\s+${forbidden}\\s*:`, 'mu'));
  }
  assert.doesNotMatch(profile, /lookup_agent/iu);

  const systemBlock = sections[systemIndex] ?? '';
  const suffix = systemBlock.match(/\n\s+personaSuffix:\s*\|-\n([\s\S]*?)(?=\n- insert:|$)/u)?.[1] ?? '';
  assert.match(suffix, /voice_report/iu);
  assert.match(suffix, /汇总|汇报/u);
  assert.match(suffix, /subagent-settled|完成回调/u);
  assert.match(suffix, /无新增结论|不复述/u);
});
