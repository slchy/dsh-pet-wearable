import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import { InProcessDshAgent, type HostSessionController, type HostSessionFollowFrame } from '../src/in-process-agent.ts';
import { SpeechAlreadyClaimedError } from '../src/voice/announcement-outbox.ts';
import { InMemoryBackgroundTaskLedgerV2, isAttemptSpeechPending } from '../src/voice/background-task-ledger-v2.ts';
import { CascadeLedgerBridge, wrapCascadeWithLedger } from '../src/voice/pipelines/cascade-ledger-bridge.ts';
import type { AnnounceMeta } from '../src/voice/providers.ts';
import type { AttemptRef } from '../src/voice/task-identity.ts';

const SESSION = 'u3-parent';
const BODY = '第一项核对已经完成。';
const OPTIONS = { timeout: 5_000 };
const SNAPSHOT = { type: 'snapshot', cursor: 0, records: [], hasMore: false } satisfies HostSessionFollowFrame;

function event(seq: number, type: string, data: Record<string, unknown>, sessionId = SESSION): HostSessionFollowFrame {
  return { type: 'event', event: { type, seq, sessionId, data } };
}

function assistant(seq: number, text: string, turn = 1): HostSessionFollowFrame {
  return event(seq, 'assistant/message', { turn, message: { content: [{ type: 'text', text }] } });
}

function turnEnd(seq: number, turn = 1): HostSessionFollowFrame {
  return event(seq, 'turn/end', { turn, reason: { kind: 'stop' } });
}

function catalog(seq: number, childId: string, label?: string): HostSessionFollowFrame {
  return event(seq, 'subagent/catalog', {
    turn: 1, childId, parentSessionId: SESSION, ...(label === undefined ? {} : { label }),
  });
}

function finished(seq: number, childId: string, detail: string): HostSessionFollowFrame {
  return event(seq, 'subagent.finished', {
    parentSessionId: SESSION, childSessionId: childId, status: 'completed', lastAssistantMessage: detail,
  }, childId);
}

class WatcherFeed {
  private readonly batches: Array<{ frames: readonly HostSessionFollowFrame[]; consumed(): void }> = [];
  private wake: (() => void) | undefined;

  send(frames: readonly HostSessionFollowFrame[]): Promise<void> {
    return new Promise((resolve) => {
      this.batches.push({ frames, consumed: resolve });
      this.wake?.();
    });
  }

  async *stream(signal: AbortSignal): AsyncGenerator<HostSessionFollowFrame> {
    const abort = () => this.wake?.();
    signal.addEventListener('abort', abort, { once: true });
    try {
      yield SNAPSHOT;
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
        batch.consumed();
      }
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

function agentForTurn(
  t: TestContext,
  frames: readonly HostSessionFollowFrame[],
  options: {
    readonly watcher?: WatcherFeed;
    readonly ledger?: InMemoryBackgroundTaskLedgerV2;
    readonly beforeEnd?: Promise<void>;
  } = {},
): InProcessDshAgent {
  let watcher = options.watcher;
  const controller: HostSessionController = {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: SESSION }),
    prompt: async () => ({ accepted: true }),
    cancel: () => ({ accepted: true }),
    follow: (_request, signal) => {
      if (watcher !== undefined) {
        const feed = watcher;
        watcher = undefined;
        return feed.stream(signal);
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield SNAPSHOT;
          yield event(1, 'turn/start', { turn: 1 });
          for (const frame of frames) {
            if (signal.aborted) return;
            yield frame;
          }
          await options.beforeEnd;
          if (!signal.aborted) yield turnEnd(frames.length + 2);
        },
      };
    },
  };
  const agent = new InProcessDshAgent({
    controller, workDir: 'C:/voice-work', watchSpontaneous: options.watcher !== undefined, ledger: options.ledger,
  });
  t.after(() => agent.dispose());
  return agent;
}

function subagentTarget(childId: string, label?: string) {
  return {
    targetId: childId, kind: 'continuable_subagent', childId, parentSessionId: SESSION,
    ...(label === undefined ? {} : { label }),
  };
}

test('S1 job 先于子代理登记时保留首次顺序与双方元数据', OPTIONS, async (t) => {
  const agent = agentForTurn(t, [
    event(2, 'job/registered', { turn: 1, jobId: 'job-a', label: ' 整理\t资料 ', description: '备用描述' }),
    catalog(3, 'child-b', ' 核对　来源 '),
    assistant(4, BODY),
  ]);
  const reply = await agent.reply('核对资料');
  assert.equal(reply.asyncDispatched, true);
  assert.deepEqual(reply.asyncDispatches, [
    { targetId: 'job-a', kind: 'job', label: '整理 资料' },
    subagentTarget('child-b', '核对 来源'),
  ]);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
});

test('S1 子代理先于 job 登记时保留首次顺序，job 标签支持 description', OPTIONS, async (t) => {
  const agent = agentForTurn(t, [
    catalog(2, 'child-a', '核对来源'),
    event(3, 'job/registered', { turn: 1, jobId: 'job-b', description: ' 生成\n索引 ', command: '备用命令' }),
    assistant(4, BODY),
  ]);
  const reply = await agent.reply('核对资料');
  assert.deepEqual(reply.asyncDispatches, [
    subagentTarget('child-a', '核对来源'),
    { targetId: 'job-b', kind: 'job', label: '生成 索引' },
  ]);
});

test('S1 重复登记补齐缺失标签，保留首个合法标签及首次出现顺序', OPTIONS, async (t) => {
  const agent = agentForTurn(t, [
    event(2, 'job/registered', { turn: 1, jobId: 'job-a' }),
    catalog(3, 'child-b', ' \t '),
    event(4, 'job/registered', { turn: 1, jobId: 'job-a', command: '补齐作业标签' }),
    catalog(5, 'child-c', ' \t '),
    catalog(6, 'child-b', '补齐子代理标签'),
    event(7, 'job/registered', { turn: 1, jobId: 'job-a', label: '重复作业标签' }),
    catalog(8, 'child-b', '重复子代理标签'),
    assistant(9, BODY),
  ]);
  const reply = await agent.reply('核对资料');
  assert.deepEqual(reply.asyncDispatches, [
    { targetId: 'job-a', kind: 'job', label: '补齐作业标签' },
    subagentTarget('child-b', '补齐子代理标签'),
    subagentTarget('child-c'),
  ]);
});

test('S1/S2 send_message 登记可续作子代理，单目标兼容字段完整', OPTIONS, async (t) => {
  const agent = agentForTurn(t, [
    event(2, 'tool/call', {
      turn: 1, callId: 'send-a', name: 'send_message', arguments: { agent_id: 'child-a' },
    }),
    event(3, 'tool/result', { turn: 1, accepted: true, message: { toolCallId: 'send-a' } }),
    finished(4, 'child-a', BODY),
    assistant(5, BODY),
  ]);
  const reply = await agent.reply('请继续复核');
  assert.equal(reply.speech, BODY);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-a');
  assert.equal(reply.asyncKind, 'continuable_subagent');
  assert.equal(reply.asyncChildId, 'child-a');
  assert.equal(reply.asyncParentSessionId, SESSION);
  assert.deepEqual(reply.asyncDispatches, [subagentTarget('child-a')]);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
});

test('S2 混合轮保留已终局和运行中的目标，旧目标字段指向运行中的 job', OPTIONS, async (t) => {
  const agent = agentForTurn(t, [
    catalog(2, 'child-a', '第一项核对'),
    event(3, 'job/registered', { turn: 1, jobId: 'job-b', label: '第二项核对' }),
    finished(4, 'child-a', BODY),
    assistant(5, BODY),
  ]);
  const reply = await agent.reply('核对两项资料');
  assert.equal(reply.speech, BODY);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'job-b');
  assert.equal(reply.asyncKind, 'job');
  assert.equal(reply.asyncChildId, undefined);
  assert.equal(reply.asyncParentSessionId, SESSION);
  assert.deepEqual(reply.asyncDispatches, [
    subagentTarget('child-a', '第一项核对'),
    { targetId: 'job-b', kind: 'job', label: '第二项核对' },
  ]);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
});

test('S2 全部目标同轮终局且正文非空时仍保留两项派发并省略旧消耗字段', OPTIONS, async (t) => {
  const speech = '两项核对均已完成。';
  const agent = agentForTurn(t, [
    catalog(2, 'child-a'),
    event(3, 'job/registered', { turn: 1, jobId: 'job-b' }),
    finished(4, 'child-a', BODY),
    event(5, 'job/settled', { jobId: 'job-b', owner: SESSION, status: 'completed', detail: '第二项也已完成。' }),
    assistant(6, speech),
  ]);
  const reply = await agent.reply('核对两项资料');
  assert.equal(reply.text, speech);
  assert.equal(reply.speech, speech);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
  assert.deepEqual(reply.asyncDispatches, [subagentTarget('child-a'), { targetId: 'job-b', kind: 'job' }]);
});

function watchingCascade(t: TestContext, frames: readonly HostSessionFollowFrame[]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const watcher = new WatcherFeed();
  const consumed = watcher.send([event(1, 'turn/start', { turn: 1 }), ...frames]);
  const agent = agentForTurn(t, [...frames, assistant(frames.length + 2, BODY)], { watcher, ledger, beforeEnd: consumed });
  const bridge = new CascadeLedgerBridge({ ledger, inner: agent });
  t.after(() => bridge.dispose());
  const cascade = wrapCascadeWithLedger(agent, bridge);
  const reports: Array<{ speech: string; meta: AnnounceMeta | undefined }> = [];
  assert.ok(cascade.setAnnouncer);
  cascade.setAnnouncer((speech, _emotion, meta) => { reports.push({ speech, meta }); });
  return { cascade, ledger, watcher, reports };
}

async function assertNativeFallback(
  t: TestContext,
  { ledger, reports }: ReturnType<typeof watchingCascade>,
  ref: AttemptRef,
  result: string,
): Promise<void> {
  const taskEntries = () => ledger.outbox.listAll().filter((entry) =>
    entry.sourceRefs.some((sourceRef) => sourceRef.taskId === ref.taskId));
  const taskReports = () => reports.filter(({ speech, meta }) => speech === result || meta?.taskId === ref.taskId)
    .map(({ speech, meta }) => ({ speech, announceId: meta?.announceId, sourceRefs: meta?.sourceRefs }));

  t.mock.timers.tick(2_499);
  await flush();
  assert.deepEqual(taskEntries(), []);
  assert.deepEqual(taskReports(), []);

  t.mock.timers.tick(1);
  await flush();
  const entries = taskEntries();
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry);
  assert.equal(entry.status, 'pending');
  assert.deepEqual(entry.sourceRefs, [ref]);
  assert.equal(entry.payload.speech, result);
  assert.deepEqual(taskReports(), [{ speech: result, announceId: entry.announceId, sourceRefs: [ref] }]);
}

test('S3 Web Cascade 同轮收编两个非静默子代理，仍运行的子代理经原生回退独立播报', OPTIONS, async (t) => {
  const fixture = watchingCascade(t, [catalog(2, 'child-a'), catalog(3, 'child-b'), finished(4, 'child-a', BODY)]);
  const { cascade, ledger, watcher } = fixture;

  await cascade.reply('分别核对两项资料');
  await flush();
  const tasks = ledger.list();
  assert.equal(tasks.length, 2);
  const byTarget = new Map(tasks.map((task) => [task.attempts[0]?.binding?.asyncTargetId, task]));
  const taskA = byTarget.get('child-a');
  const taskB = byTarget.get('child-b');
  assert.ok(taskA);
  assert.ok(taskB);
  assert.equal(taskA.silent, false);
  assert.equal(taskB.silent, false);
  assert.equal(taskA.attempts[0]?.state, 'completed');
  const attemptB = taskB.attempts[0];
  assert.ok(attemptB);
  assert.equal(attemptB.state, 'running');
  const refB = { taskId: taskB.taskId, attemptId: attemptB.attemptId };

  const resultB = '第二项核对完成，档案日期为十二月十四日。';
  await watcher.send([finished(7, 'child-b', resultB)]);
  assert.equal(ledger.get(refB.taskId)?.attempts[0]?.state, 'completed');
  await assertNativeFallback(t, fixture, refB, resultB);
});

test('S4 仓根 AgentReplyView 已删除旧消耗字段', () => {
  const source = readFileSync(new URL('../../../src/providers.ts', import.meta.url), 'utf8');
  assert.equal(/\basyncConsumedInTurn\b['"]?\s*\??\s*:/u.test(source), false, 'providers.ts 声明了旧字段');
});

test('S4 Web agent 已删除旧消耗字段与判据', () => {
  const source = readFileSync(new URL('../src/in-process-agent.ts', import.meta.url), 'utf8');
  assert.deepEqual(source.match(/\b(?:asyncConsumedInTurn|allLegalTargetsConsumedInTurn|consumedInTurn)\b/gu) ?? [], []);
});

test('S5 普通同步轮返回正文且省略异步派发字段', OPTIONS, async (t) => {
  const speech = '已经核实正式标题。';
  const agent = agentForTurn(t, [assistant(2, speech)]);
  const reply = await agent.reply('正式标题是什么？');
  assert.equal(reply.text, speech);
  assert.equal(reply.speech, speech);
  assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
  assert.equal(Object.hasOwn(reply, 'asyncDispatches'), false);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
});

test('S5 空白宿主目标不构成异步派发', OPTIONS, async (t) => {
  const agent = agentForTurn(t, [
    catalog(2, ' \t '),
    event(3, 'job/registered', { turn: 1, jobId: ' \n ' }),
    assistant(4, BODY),
  ]);
  const reply = await agent.reply('核对资料');
  assert.equal(reply.speech, BODY);
  assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
  assert.equal(Object.hasOwn(reply, 'asyncDispatches'), false);
});

test('S5 Web Cascade 单目标同轮原生终局保持账本绑定和回退播报', OPTIONS, async (t) => {
  const fixture = watchingCascade(t, [catalog(2, 'child-a'), finished(3, 'child-a', BODY)]);
  const { cascade, ledger } = fixture;
  const reply = await cascade.reply('核对第一项资料');
  assert.equal(reply.speech, BODY);
  assert.equal(reply.asyncTargetId, 'child-a');
  const tasks = ledger.list();
  assert.equal(tasks.length, 1);
  const task = tasks[0];
  assert.ok(task);
  assert.equal(task.silent, false);
  const attempt = task.attempts[0];
  assert.ok(attempt);
  assert.equal(attempt.binding?.asyncTargetId, 'child-a');
  assert.equal(attempt.state, 'completed');
  await assertNativeFallback(t, fixture, { taskId: task.taskId, attemptId: attempt.attemptId }, BODY);
});

test('S5 Web 离线单目标原生终局先落账，回调正文只生成一条关联公告', OPTIONS, async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const ref = ledger.create({ query: '核对资料', source: 'tool_call', silent: false, dshSessionId: SESSION });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent', asyncTargetId: 'child-offline', childId: 'child-offline',
    parentSessionId: SESSION, dshSessionId: SESSION, delegated: true,
  });
  const watcher = new WatcherFeed();
  const agent = agentForTurn(t, [], { watcher, ledger });
  await agent.ensureSession();

  await watcher.send([finished(1, 'child-offline', '已找到原始档案。')]);
  assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'completed');
  assert.deepEqual(ledger.outbox.listAll(), []);

  const speech = '原始档案已核实，记录属实。';
  const callback = (seq: number, turn: number) => [
    event(seq, 'turn/start', { turn }),
    event(seq + 1, 'user/message', {
      id: `notice-${turn}`, turn, source: { kind: 'subagent-settled', senderSessionId: 'child-offline' },
    }),
    assistant(seq + 2, speech, turn),
    turnEnd(seq + 3, turn),
  ];
  await watcher.send([...callback(2, 1), ...callback(6, 2)]);
  assert.equal(ledger.list().length, 1);
  const entries = ledger.outbox.listAll();
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.status, 'pending');
  assert.deepEqual(entries[0]?.sourceRefs, [ref]);
  assert.equal(entries[0]?.payload.speech, speech);
});

test('S5 C1.1 requireUnclaimed 入队原子认领，拒绝重复投递且不改账本', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const ref = ledger.create({ query: '核对资料', source: 'tool_call', silent: false });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, { kind: 'job', asyncTargetId: 'job-claim', delegated: true });
  ledger.recordResult(ref.taskId, ref.attemptId, {
    attemptId: ref.attemptId, status: 'completed', summary: BODY,
  }, { enqueue: false });
  const task = ledger.get(ref.taskId);
  assert.ok(task);
  const attempt = task.attempts[0];
  assert.ok(attempt);
  assert.equal(isAttemptSpeechPending(task, attempt, ledger.processEpoch), true);

  const item = ledger.outbox.enqueue({ sourceRefs: [ref], payload: { speech: BODY }, requireUnclaimed: true });
  assert.deepEqual(item.sourceRefs, [ref]);
  assert.equal(Object.hasOwn(item, 'requireUnclaimed'), false);
  assert.equal(ledger.get(ref.taskId)?.attempts[0]?.speechEnqueued, true);
  const before = ledger.ledgerSeq;
  assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [ref], payload: { speech: '重复播报的正文。' }, requireUnclaimed: true,
  }), SpeechAlreadyClaimedError);
  assert.equal(ledger.ledgerSeq, before);
  assert.deepEqual(ledger.outbox.listAll(), [item]);
});
