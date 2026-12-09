/**
 * 旧回放冒烟：`FrontedAgent` 只在 `--replay` / 旧监听 `legacy-fronted-assembly`
 * 中构造，流式主路径已由 `LiveOrchestrator` / `TurnRunner` 承担。
 *
 * 这里只保留五条旧回放仍依赖的边界：
 * 1. 直接快答：形态合格就走 fast lane，不打扰后端；
 * 2. 委派后台：模型判 `[[DELEGATE]]` 时交给 inner，并返回后端结论；
 * 3. 投机命中：复用快车道结果，取消在途 dsh，后端增量不漏进下游；
 * 4. 取消/中止：`cancelTurn` 中断在途请求，再由 inner 作答；
 * 5. 流式增量：`attachLiveSink` 逐段透传给下游。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { FrontedAgent } from '../src/fronted-agent.ts';
import type { AgentProvider, AgentReplyView } from '../src/providers.ts';

interface FakeInner {
  readonly agent: AgentProvider;
  readonly calls: Array<{ text: string; note?: string | undefined }>;
  /** 模拟 dsh 往流式通道推一段增量（走 FrontedAgent 装的闸门） */
  readonly push: (text: string) => void;
}

function fakeInner(): FakeInner {
  const calls: Array<{ text: string; note?: string | undefined }> = [];
  let sink: ((text: string) => void) | null = null;
  const agent: AgentProvider = {
    name: 'dsh',
    reply: async (text: string, _image, note): Promise<AgentReplyView> => {
      calls.push({ text, note });
      return { text: '慢车道答复。', speech: '慢车道答复。' };
    },
    attachLiveSink: (next) => { sink = next; },
  };
  return { agent, calls, push: (text) => { sink?.(text); } };
}

/** 把若干 token 拼成一条 SSE 响应（DeepSeek 兼容格式） */
function sse(tokens: string[], status = 200): Response {
  const body = tokens
    .map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n';
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

/** 每个 token 之间隔 `gapMs`，用来验证增量是逐段透传而不是整句一次性到达 */
function slowSse(tokens: string[], gapMs: number): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const t of tokens) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`));
        await new Promise((resolve) => setTimeout(resolve, gapMs));
      }
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

function agentWith(
  inner: AgentProvider,
  fetchImpl: typeof fetch,
  extra: Partial<ConstructorParameters<typeof FrontedAgent>[0]> = {},
): FrontedAgent {
  return new FrontedAgent({
    inner,
    apiKey: 'k',
    fetchImpl,
    log: () => {},
    ...extra,
  });
}

test('直接快答：形态合格就走 fast lane，不打扰后端', async () => {
  const inner = fakeInner();
  const agent = agentWith(
    inner.agent,
    async () => sse(['[平静]', '在呢哥。']),
    { speculate: false },
  );

  const reply = await agent.reply('你好呀');

  assert.equal(reply.path, 'fast');
  assert.equal(reply.speech, '在呢哥。');
  assert.deepEqual(inner.calls, [], '快车道命中时 dsh 一次都不该被调用');
});

test('委派后台：快模型判 [[DELEGATE]] 时交给 inner，返回后端结论', async () => {
  const inner = fakeInner();
  const agent = agentWith(
    inner.agent,
    async () => sse(['[[', 'DELEGATE]]']),
    { speculate: false },
  );
  const seen: string[] = [];
  agent.attachLiveSink((text) => { seen.push(text); });

  const reply = await agent.reply('订单查到哪了');

  assert.equal(reply.path, 'dsh');
  assert.equal(reply.speech, '慢车道答复。');
  assert.equal(inner.calls.length, 1, '委派必须落到一次后端调用');
  assert.deepEqual(seen, [], '暗号一个字都不能推给下游');
});

test('投机命中：复用快车道结果并取消在途 dsh，后端增量不漏进下游', async () => {
  const inner = fakeInner();
  const gate: { release: (() => void) | null } = { release: null };
  let innerCalls = 0;
  let cancelled = 0;
  const wrapped: AgentProvider = {
    ...inner.agent,
    cancelTurn: () => { cancelled += 1; },
    reply: async () => {
      innerCalls += 1;
      inner.push('慢车道已经开始说话了');
      await new Promise<void>((resolve) => { gate.release = () => { resolve(); }; });
      return { text: '慢车道答复。', speech: '慢车道答复。' };
    },
  };
  const agent = agentWith(wrapped, async () => slowSse(['我在', '呢。'], 40));
  const seen: string[] = [];
  agent.attachLiveSink((text) => { seen.push(text); });

  const reply = await agent.reply('你好呀');
  gate.release?.();

  assert.equal(reply.path, 'fast');
  assert.equal(reply.speech, '我在呢。');
  assert.equal(innerCalls, 1, '投机时 dsh 与快模型同时起跑');
  assert.equal(cancelled, 1, '快车道胜出后必须取消在途 dsh');
  assert.ok(!seen.includes('慢车道已经开始说话了'), '被取消那轮的增量不能混进下游');
});

test('取消/中止：cancelTurn 中断在途快模型请求，再由 inner 作答', async () => {
  const inner = fakeInner();
  let cancelled = 0;
  let aborted = false;
  const agent = agentWith(
    { ...inner.agent, cancelTurn: () => { cancelled += 1; } },
    (async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    }) as unknown as typeof fetch,
    { speculate: false },
  );
  const ticket = { no: asTurnNo(1), gen: asTurnGen(1) };

  const pending = agent.reply('你好呀', undefined, undefined, { ticket });
  await new Promise((resolve) => setTimeout(resolve, 10));
  agent.cancelTurn(ticket);
  const reply = await pending;

  assert.equal(aborted, true, '在途 HTTP 必须被 abort');
  assert.equal(cancelled, 1, 'inner 按本轮票据收到取消');
  assert.equal(reply.path, 'dsh', '快车道被中止后应回退到 inner');
  assert.equal(reply.speech, '慢车道答复。');
});

test('流式增量：attachLiveSink 逐段透传给下游', async () => {
  const inner = fakeInner();
  const agent = agentWith(
    inner.agent,
    async () => slowSse(['我在', '呢', '。'], 20),
    { speculate: false },
  );
  const seen: string[] = [];
  agent.attachLiveSink((text) => { seen.push(text); });

  const reply = await agent.reply('你好呀');

  assert.equal(reply.speech, '我在呢。');
  assert.deepEqual(seen, ['我在', '呢', '。'], '分段边界应与 token 对齐，不能等整句');
});
