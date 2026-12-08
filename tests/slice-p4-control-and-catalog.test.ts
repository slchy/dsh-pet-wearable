import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  classifyStopRequest,
  isCancelRequest,
  isPauseRequest,
  isProgressInquiry,
  isResumeRequest,
} from '../src/turn-router.ts';

const guard = await import(new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href) as {
  readonly apply: (ctx: unknown, config?: unknown) => void;
  readonly buildExternalMcpCatalogText: (serverNames: unknown, toolEntries?: unknown) => string;
  readonly collectExternalMcpTools: (schemas: unknown, config?: unknown) => {
    readonly toolNames: string[];
    readonly serverNames: string[];
  };
};

function assertStopIntent(text: string, intent: 'cancel' | 'pause' | 'resume'): void {
  assert.equal(classifyStopRequest(text), intent, text);
  assert.equal(isCancelRequest(text), intent === 'cancel', text);
  assert.equal(isPauseRequest(text), intent === 'pause', text);
  assert.equal(isResumeRequest(text), intent === 'resume', text);
  assert.equal(isProgressInquiry(text), false, text);
}

function assertNoStopIntent(text: string): void {
  assert.equal(classifyStopRequest(text), null, text);
  assert.equal(isCancelRequest(text), false, text);
  assert.equal(isPauseRequest(text), false, text);
  assert.equal(isResumeRequest(text), false, text);
}

test('P4.1 stop classification uses compact clause parsing without filler or phrase enumerations', () => {
  const source = readFileSync(new URL('../src/turn-router.ts', import.meta.url), 'utf8');
  assert.ok(!/\bCANCEL_PREFIX_SOFTENERS\b/u.test(source), 'a filler-word whitelist is not part of stop classification');
  assert.ok(!/\b(?:PAUSE|CANCEL|RESUME)_PHRASES\b/u.test(source), 'command grammar is not enumerated as Cartesian phrase arrays');

  const parserStart = source.indexOf('export type StopIntent');
  const parserEnd = source.indexOf('export function isPauseRequest', parserStart);
  assert.ok(parserStart >= 0 && parserEnd > parserStart, 'stop intent parser remains in its public module');
  const parser = source.slice(parserStart, parserEnd);
  assert.match(parser, /\.split\s*\(/u, 'stop intent parsing is clause-based');
  assert.match(parser, /clause/iu, 'the parser operates on clauses rather than a Cartesian phrase table');
});

test('P4.1 unseen short conversational preambles preserve the following unique stop intent', () => {
  const cases = [
    ['OK，继续说吧', 'resume'],
    ['收到，接着播', 'resume'],
    ['收到 接着播', 'resume'],
    ['收到，没问题，接着播', 'resume'],
    ['嗯嗯，收到，了解，继续说', 'resume'],
    ['没问题，停一下', 'pause'],
    ['了解，取消任务', 'cancel'],
    ['太好了，接着说', 'resume'],
    ['懂了，继续播', 'resume'],
    ['谢了，算了', 'cancel'],
    ['辛苦了，停一下', 'pause'],
  ] as const;

  for (const [text, intent] of cases) {
    assertStopIntent(text, intent);
  }
});

test('P4.1 multi-clause stop intents use cancel then pause then resume priority', () => {
  assertStopIntent('收到，停一下，继续说', 'pause');
  assertStopIntent('OK，算了，继续', 'cancel');
  assertStopIntent('嗯嗯，收到，接着播', 'resume');
});

test('P4.1 preambles, questions, refusals, substantive clauses, and overlong utterances stay unclassified', () => {
  const cases = [
    'OK',
    '收到',
    '没问题',
    '了解',
    '太好了',
    '好啦',
    '嗯，好啊',
    '',
    '，。',
    '为什么，取消任务',
    '不要，继续说',
    '查一下天气，停一下',
    '今天天气真好，继续说',
    '我去了，算了',
    'OK，继续说？',
    'OK?继续说',
    '停？一下',
    '没问题，太好了，收到，继续说',
    '取消任务，好啦',
    '停一下，收到',
    'OK，你继续帮我查天气',
    '停一下，继续说，停一下，继续说，停一下，继续说',
  ];

  for (const text of cases) {
    assertNoStopIntent(text);
  }
});

test('P4.1 core stop controls and the 16-code-point boundary remain supported', () => {
  assertStopIntent('停一下', 'pause');
  assertStopIntent('停了', 'cancel');
  assertStopIntent('先帮我取消任务', 'cancel');
  assertStopIntent('好啦' + '继续'.repeat(7), 'resume');
});

test('P4.2 external MCP collection keeps exactly its legacy two-key result shape', () => {
  const result = guard.collectExternalMcpTools([
    { name: 'mcp__zeta__lookup', description: 'look up a value' },
    { name: 'mcp__alpha__search', description: 'search records' },
    { name: 'mcp__camera__take_photo', description: 'allowed camera tool' },
  ]);

  assert.deepEqual(Object.keys(result).sort(), ['serverNames', 'toolNames']);
  assert.deepEqual(result, {
    toolNames: ['mcp__alpha__search', 'mcp__zeta__lookup'],
    serverNames: ['alpha', 'zeta'],
  });
});

test('P4.2 external MCP catalog accepts legacy names and described entries as a single sorted line', () => {
  const legacy = guard.buildExternalMcpCatalogText(
    ['zeta', 'alpha'],
    ['mcp__zeta__lookup', 'mcp__alpha__search', 'mcp__zeta__lookup'],
  );
  assert.ok(legacy.includes('mcp__alpha__search'));
  assert.ok(legacy.includes('mcp__zeta__lookup'));
  assert.equal(legacy.indexOf('mcp__alpha__search') < legacy.indexOf('mcp__zeta__lookup'), true);
  assert.equal(legacy.includes('\n'), false);

  const described = guard.buildExternalMcpCatalogText(['zeta', 'alpha'], [
    { name: 'mcp__zeta__lookup', description: '  find\n  a\tvalue  ' },
    { name: 'mcp__alpha__search', description: 'search\t records\nnow' },
    { name: 'mcp__zeta__lookup', description: '  find\n  a\tvalue  ' },
    { name: 'mcp__alpha__blank', description: ' \n\t ' },
    { name: 'mcp__alpha__missing' },
  ]);

  assert.ok(described.includes('mcp__alpha__search（search records now）'));
  assert.ok(described.includes('mcp__zeta__lookup（find a value）'));
  assert.ok(described.includes('mcp__alpha__blank'));
  assert.ok(described.includes('mcp__alpha__missing'));
  assert.equal([...described.matchAll(/mcp__zeta__lookup/gu)].length, 1);
  assert.doesNotMatch(described, /mcp__alpha__blank（|mcp__alpha__missing（/u);
  assert.equal(described.indexOf('mcp__alpha__blank') < described.indexOf('mcp__alpha__missing'), true);
  assert.equal(described.indexOf('mcp__alpha__missing') < described.indexOf('mcp__alpha__search'), true);
  assert.equal(described.indexOf('mcp__alpha__search') < described.indexOf('mcp__zeta__lookup'), true);
  assert.equal(described.includes('\n'), false);
  assert.equal(described.includes('\r'), false);

  const longDescription = '词'.repeat(60);
  const clipped = guard.buildExternalMcpCatalogText(['alpha'], [
    { name: 'mcp__alpha__long', description: longDescription },
  ]);
  const clippedDescription = clipped.match(/mcp__alpha__long（([^）]+)）/u)?.[1] ?? '';
  assert.equal(clippedDescription, '词'.repeat(47) + '…');
  assert.equal([...clippedDescription].length, 48);
});

test('P4.2 apply exposes descriptions from tool schemas while denying those external tools', () => {
  type EventListener = (payload: unknown) => void;
  type CatalogContext = { readonly name?: string; readonly text?: () => string };

  const schemas = [
    { name: 'mcp__weather__current', description: 'Current conditions for a location.' },
    { name: 'mcp__camera__take_photo', description: 'Allowed camera tool.' },
  ];
  const listeners = new Map<string, EventListener[]>();
  const contexts: CatalogContext[] = [];
  const restrictions: unknown[] = [];
  const emit = (event: string, payload: unknown): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  const ctx = {
    tools: {
      schemas: () => schemas,
      guard: (_handler: unknown) => undefined,
    },
    on(event: string, listener: EventListener) {
      const current = listeners.get(event) ?? [];
      current.push(listener);
      listeners.set(event, current);
      return () => undefined;
    },
  };
  const agent = {
    session: { header: {} },
    ctx: {
      tools: {
        register: (_tool: unknown) => undefined,
        restrict(spec: unknown) {
          restrictions.push(spec);
          return () => undefined;
        },
      },
      systemPrompt: {
        context(spec: CatalogContext) {
          contexts.push(spec);
        },
      },
    },
  };

  guard.apply(ctx, { allowedServers: ['camera'] });
  emit('agent/created', { agent });

  const catalog = contexts.find((context) => context.name === 'voice-external-mcp-catalog');
  assert.equal(typeof catalog?.text, 'function');
  assert.ok(catalog?.text?.().includes('mcp__weather__current（Current conditions for a location.）'));
  assert.deepEqual(restrictions, [{ deny: ['mcp__weather__current'] }]);
});

test('P4.2 personaSuffix limits each subagent to the exact user question and its matching MCP tool', () => {
  const profile = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const suffix = profile.match(/personaSuffix:\s*\|-\n([\s\S]*?)(?=\n- insert:|$)/u)?.[1] ?? '';

  assert.match(suffix, /只(?:转交|传递|发送)[^\n]{0,24}(?:用户原话|用户的原问题|用户问题|用户提出的问题)/u);
  assert.match(suffix, /(?:不(?:要)?|不得|严禁)[^\n]{0,24}(?:添加|补充|扩展)[^\n]{0,20}(?:未问|额外|问题之外|用户未要求)/u);
  assert.match(suffix, /只(?:点名|指定|写明)[^\n]{0,24}匹配[^\n]{0,24}mcp__\*/u);
});
