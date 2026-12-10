import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  InProcessDshAgent,
  type HostPromptPart,
  type HostSessionController,
  type HostSessionFollowFrame,
  type HostSessionSummary,
} from '../src/in-process-agent.ts';

const WORK = 'C:/voice-work';

function eventFrame(seq: number, type: string, data: Record<string, unknown>): HostSessionFollowFrame {
  return { type: 'event', event: { type, seq, sessionId: 'sess-1', data } };
}

function envelope(body: string): string {
  return `【TASK_RESULT】\ntaskId=task-web-1\nattemptId=attempt-web-1\nchildId=child-web-1\nbody=${body}`;
}

class FakeController implements HostSessionController {
  private readonly scripts: HostSessionFollowFrame[][] = [];
  private nextSession = 0;

  enqueue(frames: readonly HostSessionFollowFrame[]): void {
    this.scripts.push([...frames]);
  }

  list(_request: Record<string, never>, _signal: AbortSignal): Promise<{ readonly items: readonly HostSessionSummary[] }> {
    return Promise.resolve({ items: [] });
  }

  create(_request: { readonly cwd?: string; readonly sessionId?: string }): Promise<{ readonly sessionId: string }> {
    this.nextSession += 1;
    return Promise.resolve({ sessionId: `sess-${this.nextSession}` });
  }

  prompt(_request: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly mode: 'queue' | 'steer';
    readonly content: readonly HostPromptPart[];
  }, _signal: AbortSignal): Promise<{ readonly accepted: true }> {
    return Promise.resolve({ accepted: true });
  }

  cancel(_request: { readonly sessionId: string }): { readonly accepted: true } {
    return { accepted: true };
  }

  follow(
    _request: {
      readonly address: { readonly kind: 'session'; readonly sessionId: string };
      readonly assistantStream?: true;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): AsyncIterable<HostSessionFollowFrame> {
    const frames = this.scripts.shift();
    if (frames === undefined) throw new Error('follow 脚本缺失');
    return {
      async *[Symbol.asyncIterator]() {
        for (const frame of frames) {
          if (signal.aborted) return;
          yield frame;
        }
      },
    };
  }
}

function foregroundFrames(
  body: string,
  dispatch?: 'subagent/catalog',
): HostSessionFollowFrame[] {
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'turn/start', { turn: 1 }),
    eventFrame(12, 'tool/call', {
      turn: 1,
      callId: 'interrupt-1',
      name: 'interrupt_agent',
      arguments: { target: 'child-old' },
    }),
    eventFrame(13, 'tool/result', {
      turn: 1,
      accepted: true,
      message: { toolCallId: 'interrupt-1' },
    }),
    eventFrame(14, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: body }] },
    }),
    eventFrame(15, 'user/message', {
      turn: 1,
      source: { kind: 'subagent-settled', senderSessionId: 'child-old' },
    }),
  ];
  if (dispatch === 'subagent/catalog') {
    frames.push(eventFrame(16, 'subagent/catalog', { turn: 1, childId: 'child-new' }));
  }
  frames.push(
    eventFrame(dispatch === undefined ? 16 : 17, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: '[开心]' }] },
    }),
    eventFrame(dispatch === undefined ? 17 : 18, 'turn/end', {
      turn: 1,
      reason: { kind: 'stop' },
    }),
  );
  return frames;
}

async function replyWithFrames(
  t: TestContext,
  frames: readonly HostSessionFollowFrame[],
) {
  const controller = new FakeController();
  const agent = new InProcessDshAgent({ controller, workDir: WORK });
  t.after(() => agent.dispose());
  controller.enqueue(frames);
  return agent.reply('Bangumi T6');
}

test('前台通知后不可播尾步保留纯文本正文', async (t) => {
  const plain = '已经核实这一卷的正式标题。';
  const plainReply = await replyWithFrames(t, foregroundFrames(plain));
  assert.equal(plainReply.text, plain);
  assert.equal(plainReply.speech, plain);
  assert.notEqual(plainReply.asyncDispatched, true);
});

test('前台通知后不可播尾步保留合法任务信封', async (t) => {
  const wrapped = envelope('后台核对结果仍须保留。');
  const wrappedReply = await replyWithFrames(t, foregroundFrames(wrapped));
  assert.ok(wrappedReply.text.includes('body=后台核对结果仍须保留。'));
  assert.ok(wrappedReply.speech.includes('后台核对结果仍须保留。'));
  assert.equal(wrappedReply.text, wrapped);
  assert.notEqual(wrappedReply.asyncDispatched, true);
});

test('通知后新派发的 subagent/catalog 决定异步移交', async (t) => {
  const reply = await replyWithFrames(t, foregroundFrames('已找到第一条正文。', 'subagent/catalog'));
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-new');
});

test('无通知时合法任务信封仍受尾步保护', async (t) => {
  const wrapped = envelope('无通知场景下的信封正文必须保留。');
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'turn/start', { turn: 1 }),
    eventFrame(12, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: wrapped }] },
    }),
    eventFrame(13, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: '[开心]' }] },
    }),
    eventFrame(14, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ];
  const reply = await replyWithFrames(t, frames);
  assert.ok(reply.text.includes('body=无通知场景下的信封正文必须保留。'));
  assert.ok(reply.speech.includes('无通知场景下的信封正文必须保留。'));
  assert.notEqual(reply.asyncDispatched, true);
});

test('同轮目标已结算仍保留正文与宿主目标字段', async (t) => {
  const plain = '子代理同轮已完成并产出最终结论。';
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'turn/start', { turn: 1 }),
    eventFrame(12, 'tool/call', { turn: 1, callId: 'sub-1', name: 'subagent_fork', arguments: {} }),
    eventFrame(13, 'subagent/catalog', { turn: 1, childId: 'child-same-turn' }),
    eventFrame(14, 'user/message', {
      turn: 1,
      source: { kind: 'subagent-settled', senderSessionId: 'child-same-turn' },
    }),
    eventFrame(15, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: plain }] },
    }),
    eventFrame(16, 'user/message', {
      turn: 1,
      source: { kind: 'subagent-settled', senderSessionId: 'child-same-turn' },
    }),
    eventFrame(17, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: '[开心]' }] },
    }),
    eventFrame(18, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ];
  const reply = await replyWithFrames(t, frames);
  assert.equal(reply.text, plain);
  assert.equal(reply.speech, plain);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-same-turn');
});

test('纯空白 assistant/message 不得覆盖先前已提交正文', async (t) => {
  const plain = '先前已提交的完整正文。';
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'turn/start', { turn: 1 }),
    { type: 'assistant-stream', delta: '半截流式' },
    eventFrame(12, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: plain }] },
    }),
    eventFrame(13, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: '   ' }] },
    }),
    eventFrame(14, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ];
  const reply = await replyWithFrames(t, frames);
  assert.equal(reply.text, plain);
  assert.equal(reply.speech, plain);
});

test('同轮先结算子代理后仍有未结算后台 job 时 asyncTargetId 改绑该 job', async (t) => {
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'turn/start', { turn: 1 }),
    eventFrame(12, 'tool/call', { turn: 1, callId: 'sub-1', name: 'subagent_fork', arguments: {} }),
    eventFrame(13, 'subagent/catalog', { turn: 1, childId: 'child-done' }),
    eventFrame(14, 'job/registered', { turn: 1, jobId: 'job-still-open' }),
    eventFrame(15, 'user/message', {
      turn: 1,
      source: { kind: 'subagent-settled', senderSessionId: 'child-done' },
    }),
    eventFrame(16, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: '[开心]' }] },
    }),
    eventFrame(17, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ];
  const reply = await replyWithFrames(t, frames);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'job-still-open');
  assert.equal(reply.asyncKind, 'job');
  assert.equal(reply.asyncChildId, undefined);
});

test('同轮 subagent.finished 在 subagent-settled 之前到达即视为该子代理已结算', async (t) => {
  const plain = '快速子代理已经在本轮内返回完整答案。';
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'turn/start', { turn: 1 }),
    eventFrame(12, 'tool/call', { turn: 1, callId: 'sub-1', name: 'subagent_fork', arguments: {} }),
    eventFrame(13, 'subagent/catalog', { turn: 1, childId: 'child-fast' }),
    {
      type: 'event',
      event: {
        type: 'subagent.finished',
        seq: 14,
        sessionId: 'child-fast',
        data: { parentSessionId: 'sess-1', childSessionId: 'child-fast', status: 'completed' },
      },
    },
    eventFrame(15, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: plain }] },
    }),
    eventFrame(16, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ];
  const reply = await replyWithFrames(t, frames);
  assert.equal(reply.text, plain);
  assert.equal(reply.speech, plain);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-fast');
});
