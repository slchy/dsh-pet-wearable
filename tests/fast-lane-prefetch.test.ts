/**
 * 旧回放冒烟：判停前预跑（`FrontedAgent.prefetch`）的六条核心契约。
 *
 * `FrontedAgent` 只在 `--replay` / 旧监听 `legacy-fronted-assembly` 中构造，
 * 这里只保留预跑槽位仍必须守住的边界：命中复用、文本偏离重问、显式关闭、
 * 失败/超时回退、相同片段单飞、取消清空。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FrontedAgent } from '../src/fronted-agent.ts';
import type { AgentProvider, AgentReplyView } from '../src/providers.ts';

function fakeInner(): AgentProvider {
  return {
    name: 'dsh',
    reply: async (): Promise<AgentReplyView> => ({ text: '慢车道答复。', speech: '慢车道答复。' }),
    attachLiveSink: () => {},
  };
}

function sse(tokens: string[]): Response {
  const body = tokens
    .map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeAgent(fetchImpl: typeof fetch): FrontedAgent {
  return new FrontedAgent({
    inner: fakeInner(),
    apiKey: 'k',
    fetchImpl,
    speculate: false,
    log: () => {},
  });
}

/** 取请求里最后一条 user 文本，验证重问的到底是哪一句 */
function lastUserText(init: RequestInit | undefined): string {
  const body = JSON.parse(String(init?.body ?? '{}')) as {
    messages: Array<{ role: string; content: string }>;
  };
  return body.messages[body.messages.length - 1]?.content ?? '';
}

test('定稿命中：认领预跑结果，模型只被问一次', async () => {
  let asked = 0;
  const agent = makeAgent(async () => {
    asked += 1;
    return sse(['[平静]', '在呢哥。']);
  });

  assert.equal(agent.prefetch('你好呀'), true, '预跑应当起跑');
  const reply = await agent.reply('你好呀');

  assert.equal(asked, 1, '定稿已认领，reply 不该再问一遍');
  assert.equal(reply.path, 'fast');
  assert.equal(reply.speech, '在呢哥。');
});

test('文本偏离：丢弃旧预跑并按新文本重问', async () => {
  const asked: string[] = [];
  const agent = makeAgent(async (_url, init) => {
    const text = lastUserText(init);
    asked.push(text);
    return sse([`[平静]答的是${text}`]);
  });

  agent.prefetch('谢谢你');
  const reply = await agent.reply('谢谢你啦');

  assert.deepEqual(asked, ['谢谢你', '谢谢你啦'], '预跑一次 + 改文本后重问一次');
  assert.equal(reply.speech, '答的是谢谢你啦', '用户只能听到新文本的答复');
});

test('显式关闭：prefetch: false 时不发预跑请求', () => {
  let asked = 0;
  const agent = new FrontedAgent({
    inner: fakeInner(),
    apiKey: 'k',
    speculate: false,
    prefetch: false,
    log: () => {},
    fetchImpl: async () => {
      asked += 1;
      return sse(['[平静]在呢哥。']);
    },
  });

  assert.equal(agent.prefetch('你好呀'), false);
  assert.equal(asked, 0, '开关关掉就不该发请求');
});

test('预跑超时：零产出的死结果不认领，现场重跑后正常作答', async () => {
  let calls = 0;
  const agent = new FrontedAgent({
    inner: fakeInner(),
    apiKey: 'k',
    timeoutMs: 20,
    speculate: false,
    log: () => {},
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls > 1) {
        return sse(['[平静]', '在呢哥。']);
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as unknown as typeof fetch,
  });

  agent.prefetch('你好呀');
  await new Promise((resolve) => setTimeout(resolve, 50));   // 等首字超时把预跑判死

  const reply = await agent.reply('你好呀');

  assert.equal(calls, 2, '零产出的死预跑必须现场重跑，不能一路掉 dsh');
  assert.equal(reply.path, 'fast');
  assert.equal(reply.speech, '在呢哥。');
});

test('相同片段单飞：预跑在途时重复上报不重发', async () => {
  let asked = 0;
  const agent = makeAgent(async () => {
    asked += 1;
    return sse(['[平静]', '在呢哥。']);
  });

  assert.equal(agent.prefetch('你好呀'), true);
  assert.equal(agent.prefetch('你好呀'), true);
  assert.equal(asked, 1, '同一片段只允许一趟在途');

  const reply = await agent.reply('你好呀');
  assert.equal(asked, 1);
  assert.equal(reply.speech, '在呢哥。');
});

test('取消/清空：dropPrefetch 中止在途预跑，reply 安全回退且后续可重新预跑', async () => {
  let calls = 0;
  let aborted = false;
  const agent = new FrontedAgent({
    inner: fakeInner(),
    apiKey: 'k',
    speculate: false,
    log: () => {},
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls > 1) {
        return sse(['[平静]', '在呢哥。']);
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    }) as unknown as typeof fetch,
  });

  assert.equal(agent.prefetch('你好呀'), true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  agent.dropPrefetch('插话取消');

  assert.equal(aborted, true, '在途预跑必须被 abort');
  const fallbackReply = await agent.reply('你好呀');
  assert.equal(calls, 2, '遇到已中止预跑时 reply 必须安全回退重发一次请求');
  assert.equal(fallbackReply.path, 'fast');
  assert.equal(fallbackReply.speech, '在呢哥。');

  assert.equal(agent.prefetch('第二句'), true, '清空后新一句应能重新起跑');
  assert.equal(calls, 3);
  const nextReply = await agent.reply('第二句');
  assert.equal(calls, 3, '重新预跑的命中结果应被复用');
  assert.equal(nextReply.speech, '在呢哥。');
});
