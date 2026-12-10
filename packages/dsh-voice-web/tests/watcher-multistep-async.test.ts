import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  InProcessDshAgent,
  type HostSessionController,
  type HostSessionFollowFrame,
} from '../src/in-process-agent.ts';

const WORK = 'C:/voice-work';
const SESSION_ID = 'sess-1';
const OPTS = { timeout: 5_000 };
const WATCHER_CURSOR = 100;

interface Announcement {
  readonly speech: string;
  readonly emotion: string | undefined;
  readonly targetId: string | undefined;
}

type TurnEvent = {
  readonly type: string;
  readonly data: Record<string, unknown>;
};

type TurnFrame = TurnEvent | { readonly delta: string };

interface WatcherFixture {
  readonly agent: InProcessDshAgent;
  readonly announced: readonly Announcement[];
  readonly interrupted: readonly string[];
  readonly logs: readonly string[];
  runTurn(frames: readonly TurnFrame[], reason?: 'stop' | 'aborted'): Promise<void>;
}

function snapshot(cursor: number): HostSessionFollowFrame {
  return { type: 'snapshot', cursor, records: [], hasMore: false };
}

function eventFrame(seq: number, type: string, data: Record<string, unknown>): HostSessionFollowFrame {
  return { type: 'event', event: { type, seq, sessionId: SESSION_ID, data } };
}

function textDelta(text: string): HostSessionFollowFrame {
  return {
    type: 'assistant-stream',
    frame: { type: 'chunk', chunk: { type: 'text-delta', text } },
  };
}

function assistantMessage(text: string): TurnEvent {
  return {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
  };
}

function childMessage(kind: 'agent-message' | 'subagent-settled', childId: string): TurnEvent {
  return {
    type: 'user/message',
    data: {
      message: { content: [{ type: 'text', text: '子代理结果' }] },
      source: {
        kind,
        form: kind === 'agent-message' ? 'relay' : 'notice',
        senderSessionId: childId,
      },
    },
  };
}

class LiveFollow {
  private readonly batches: Array<{
    readonly frames: readonly HostSessionFollowFrame[];
    readonly consumed: () => void;
  }> = [];

  private wake: (() => void) | undefined;

  send(frames: readonly HostSessionFollowFrame[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const abort = () => { reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      this.batches.push({
        frames,
        consumed: () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
      });
      this.wake?.();
    });
  }

  async *stream(signal: AbortSignal): AsyncGenerator<HostSessionFollowFrame> {
    const abort = () => { this.wake?.(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) return;
      yield snapshot(WATCHER_CURSOR);

      while (!signal.aborted) {
        const batch = this.batches.shift();
        if (batch === undefined) {
          await new Promise<void>((resolve) => { this.wake = resolve; });
          this.wake = undefined;
          continue;
        }

        for (const frame of batch.frames) {
          if (signal.aborted) return;
          yield frame;
        }
        // The watcher has handled the final frame when it requests the next one.
        batch.consumed();
      }
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

async function* replyFrames(
  signal: AbortSignal,
  initialChildId: string | undefined,
): AsyncGenerator<HostSessionFollowFrame> {
  let seq = 1;
  const frames = [snapshot(seq)];
  if (initialChildId !== undefined) {
    frames.push(eventFrame(++seq, 'subagent/catalog', {
      childId: initialChildId,
      label: '任务B',
    }));
  }

  const text = initialChildId === undefined ? '在的' : '[平静]';
  const message = assistantMessage(text);
  frames.push(
    textDelta(text),
    eventFrame(++seq, message.type, message.data),
    eventFrame(++seq, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  );

  for (const frame of frames) {
    if (signal.aborted) return;
    yield frame;
  }
}

function watcherTest(
  name: string,
  run: (fixture: WatcherFixture) => Promise<void>,
  initialChildId?: string,
): void {
  test(name, OPTS, async ({ signal }) => {
    const watcher = new LiveFollow();
    const announced: Announcement[] = [];
    const interrupted: string[] = [];
    const logs: string[] = [];
    const scripts: Array<(followSignal: AbortSignal) => AsyncIterable<HostSessionFollowFrame>> = [
      (followSignal) => watcher.stream(followSignal),
      (followSignal) => replyFrames(followSignal, initialChildId),
    ];

    const controller: HostSessionController = {
      list: async () => ({ items: [] }),
      create: async (request) => ({ sessionId: request.sessionId ?? SESSION_ID }),
      prompt: async () => ({ accepted: true }),
      cancel: () => ({ accepted: true }),
      follow: (_request, followSignal) => {
        const script = scripts.shift();
        assert.ok(script, '宿主 follow 调用需要对应的脚本');
        return script(followSignal);
      },
    };

    let now = 100_000;
    let seq = WATCHER_CURSOR;
    let turn = 1;
    const agent = new InProcessDshAgent({
      controller,
      workDir: WORK,
      watchSpontaneous: true,
      now: () => now,
      log: (line) => { logs.push(line); },
      subagentController: {
        interrupt(childId) {
          interrupted.push(childId);
          return { interrupted: true };
        },
      },
    });

    try {
      agent.setAnnouncer((speech, emotion, meta) => {
        announced.push({ speech, emotion, targetId: meta?.targetId });
      });
      await agent.reply('在吗');

      await run({
        agent,
        announced,
        interrupted,
        logs,
        async runTurn(body, reason = 'stop') {
          now += 300;
          turn += 1;
          const frames = [eventFrame(++seq, 'turn/start', { turn })];
          for (const frame of body) {
            if ('delta' in frame) {
              frames.push(textDelta(frame.delta));
            } else {
              frames.push(eventFrame(++seq, frame.type, { turn, ...frame.data }));
            }
          }
          frames.push(eventFrame(++seq, 'turn/end', { turn, reason: { kind: reason } }));
          await watcher.send(frames, signal);
        },
      });
    } finally {
      agent.dispose();
    }
  });
}

function assertAnnouncement(
  announced: readonly Announcement[],
  speech: string,
  targetId: string,
  emotion?: string,
): void {
  assert.equal(announced.length, 1, '整轮应只播报一次');
  assert.equal(announced[0]?.speech, speech);
  assert.equal(announced[0]?.targetId, targetId);
  if (emotion !== undefined) assert.equal(announced[0]?.emotion, emotion);
}

async function assertDuplicateSettlementSuppressed(
  fixture: WatcherFixture,
  childId: string,
  text: string,
): Promise<void> {
  const announcementCount = fixture.announced.length;
  const logCount = fixture.logs.length;
  await fixture.runTurn([
    childMessage('subagent-settled', childId),
    assistantMessage(text),
  ]);
  assert.equal(fixture.announced.length, announcementCount, '独立的重复结算轮不得再次播报');
  assert.ok(fixture.logs.slice(logCount).some((line) => line.includes('跳过同子代理重复结算通知')));
}

watcherTest('S1a 显式分步时保留正文和来源，后续独立结算仍去重', async (fixture) => {
  await fixture.runTurn([
    { type: 'step/start', data: { step: 1 } },
    childMessage('agent-message', 'child-1'),
    assistantMessage('[平静]黎曼猜想结论'),
    { type: 'step/end', data: { step: 1 } },
    { type: 'step/start', data: { step: 2 } },
    childMessage('subagent-settled', 'child-1'),
    assistantMessage(''),
    { type: 'step/end', data: { step: 2 } },
  ]);

  assertAnnouncement(fixture.announced, '黎曼猜想结论', 'child-1', 'calm');
  await assertDuplicateSettlementSuppressed(fixture, 'child-1', '黎曼猜想结论');
});

for (const marker of ['[平静]', '[原意: 查资料]']) {
  watcherTest(`S1b 无显式分步时 ${marker} 保留前一步正文、情绪和来源`, async (fixture) => {
    await fixture.runTurn([
      childMessage('agent-message', 'child-1'),
      assistantMessage('[开心]卷一结论'),
      childMessage('subagent-settled', 'child-1'),
      assistantMessage(marker),
    ]);

    assertAnnouncement(fixture.announced, '卷一结论', 'child-1', 'happy');
    await assertDuplicateSettlementSuppressed(fixture, 'child-1', '卷一结论');
  });
}

watcherTest('S2 只有流式增量的前一步保留完整正文，不混入后一步的控制头', async (fixture) => {
  await fixture.runTurn([
    childMessage('agent-message', 'child-1'),
    { delta: '卷一' },
    { delta: '结论' },
    childMessage('subagent-settled', 'child-1'),
    { delta: '[平静]' },
    assistantMessage(''),
  ]);

  assertAnnouncement(fixture.announced, '卷一结论', 'child-1');
});

for (const text of ['[平静]', undefined]) {
  const description = text === undefined ? '无助手输出' : '只有情绪标签';
  watcherTest(`S3 后一步${description}时保留前一步的正文、情绪和来源`, async (fixture) => {
    const frames: TurnFrame[] = [
      childMessage('agent-message', 'child-1'),
      assistantMessage('[开心]结论已就绪'),
      childMessage('subagent-settled', 'child-1'),
    ];
    if (text !== undefined) frames.push(assistantMessage(text));
    await fixture.runTurn(frames);

    assertAnnouncement(fixture.announced, '结论已就绪', 'child-1', 'happy');
    await assertDuplicateSettlementSuppressed(fixture, 'child-1', '结论已就绪');
  });
}

watcherTest('S4a 已取消子代理的结算不覆盖同轮其他子代理的结果', async (fixture) => {
  fixture.agent.cancelTurn();
  assert.deepEqual(fixture.interrupted, ['child-B']);

  await fixture.runTurn([
    childMessage('agent-message', 'child-A'),
    assistantMessage('任务A完成'),
    childMessage('subagent-settled', 'child-B'),
    assistantMessage('任务B被取消'),
  ]);
  assertAnnouncement(fixture.announced, '任务A完成', 'child-A');

  const logCount = fixture.logs.length;
  await fixture.runTurn([
    childMessage('subagent-settled', 'child-B'),
    assistantMessage('任务B被取消'),
  ]);
  assert.equal(fixture.announced.length, 1, '已取消子代理的独立结算轮不得播报');
  assert.ok(fixture.logs.slice(logCount).some((line) => /取消|cancel/i.test(line)));
}, 'child-B');

watcherTest('S4b 已去重子代理的结算不覆盖同轮其他子代理的结果', async (fixture) => {
  await fixture.runTurn([
    childMessage('subagent-settled', 'child-C'),
    assistantMessage('任务C完成'),
  ]);
  assertAnnouncement(fixture.announced, '任务C完成', 'child-C');

  await fixture.runTurn([
    childMessage('agent-message', 'child-A2'),
    assistantMessage('任务A2完成'),
    childMessage('subagent-settled', 'child-C'),
    assistantMessage('任务C重复'),
  ]);
  assertAnnouncement(fixture.announced.slice(1), '任务A2完成', 'child-A2');
  await assertDuplicateSettlementSuppressed(fixture, 'child-C', '任务C重复');
});

watcherTest('S5a 后台作业多步均有正文时只播报最新一步', async (fixture) => {
  await fixture.runTurn([
    { type: 'step/start', data: { step: 1 } },
    {
      type: 'user/message',
      data: {
        message: { content: [{ type: 'text', text: '构建作业已结束' }] },
        source: { kind: 'tool-jobs', form: 'notice', jobId: 'j-1' },
      },
    },
    assistantMessage('我看一下日志'),
    { type: 'step/end', data: { step: 1 } },
    { type: 'step/start', data: { step: 2 } },
    assistantMessage('构建通过'),
    { type: 'step/end', data: { step: 2 } },
  ]);

  assertAnnouncement(fixture.announced, '构建通过', 'j-1');
});

watcherTest('S5b 同一子代理的结算更新正文，后续独立结算仍去重', async (fixture) => {
  await fixture.runTurn([
    childMessage('agent-message', 'child-1'),
    assistantMessage('初版结论'),
    childMessage('subagent-settled', 'child-1'),
    assistantMessage('终版结论'),
  ]);

  assertAnnouncement(fixture.announced, '终版结论', 'child-1');
  await assertDuplicateSettlementSuppressed(fixture, 'child-1', '终版结论');
});

watcherTest('S6 独立自发轮空正文时记录 noop', async (fixture) => {
  await fixture.runTurn([
    childMessage('agent-message', 'child-1'),
    assistantMessage(''),
  ]);

  assert.deepEqual(fixture.announced, []);
  assert.equal(fixture.logs.filter((line) => line.includes('callback_turn_empty_noop')).length, 1);
});

watcherTest('S6 独立自发轮无助手输出时静默', async (fixture) => {
  await fixture.runTurn([childMessage('agent-message', 'child-1')]);

  assert.deepEqual(fixture.announced, []);
  assert.equal(fixture.logs.filter((line) => line.includes('callback_turn_empty_noop')).length, 1);
});

const dispatches: readonly TurnEvent[] = [
  { type: 'subagent/catalog', data: { childId: 'child-9', label: '查资料' } },
  { type: 'job/registered', data: { jobId: 'j-9', kind: 'pwsh', label: '查日志' } },
];

for (const dispatch of dispatches) {
  watcherTest(`S6 ${dispatch.type} 派发尚未结算的工作时整轮静默`, async (fixture) => {
    await fixture.runTurn([
      { type: 'step/start', data: { step: 1 } },
      childMessage('agent-message', 'child-1'),
      assistantMessage('我先去查'),
      dispatch,
      { type: 'step/end', data: { step: 1 } },
      { type: 'step/start', data: { step: 2 } },
      assistantMessage(''),
      { type: 'step/end', data: { step: 2 } },
    ]);

    assert.deepEqual(fixture.announced, []);
  });
}

watcherTest('S6 宿主中止自发轮时静默', async (fixture) => {
  await fixture.runTurn([
    childMessage('agent-message', 'child-1'),
    assistantMessage('结论已就绪'),
  ], 'aborted');

  assert.deepEqual(fixture.announced, []);
});
