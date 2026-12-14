import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { InProcessDshAgent, type HostSessionController, type HostSessionFollowFrame } from '../src/in-process-agent.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/voice/background-task-ledger-v2.ts';
import { findAwaitingSpeechCandidates, settleNativeCandidateToLedger } from '../src/voice/ledger-spontaneous-bridge.ts';
import { CascadeLedgerBridge, wrapCascadeWithLedger } from '../src/voice/pipelines/cascade-ledger-bridge.ts';
import type { AnnounceMeta } from '../src/voice/providers.ts';

const SESSION = 'slice-a-web-session';
const WORK = 'C:/voice-work';
const MARKERS = ['[ASYNC]', '【ASYNC】', '［ASYNC］'];
const EMPTY_BODIES = ['', ' \n\t ', '[开心]', '[原意: 查天气]', '[原意: 查天气]\n[ASYNC]', ...MARKERS];
const ENVELOPE = '【TASK_RESULT】\ntaskId=task-a\nattemptId=attempt-a\nchildId=child-a\nbody=已核实的结论。';
const OPTIONS = { timeout: 5_000 };

function event(seq: number, type: string, data: Record<string, unknown>): HostSessionFollowFrame {
  return { type: 'event', event: { type, seq, sessionId: SESSION, data } };
}

function assistant(seq: number, text: string): HostSessionFollowFrame {
  return event(seq, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text }] } });
}

function controller(follow: HostSessionController['follow'], prompts: string[] = []): HostSessionController {
  return {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: SESSION }),
    prompt: async (request) => { prompts.push(request.requestId); return { accepted: true }; },
    cancel: () => ({ accepted: true }),
    follow,
  };
}

function foreground(t: TestContext, frames: readonly HostSessionFollowFrame[]) {
  const logs: string[] = [];
  const prompts: string[] = [];
  const host = controller((_request, signal) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'snapshot', cursor: 0, records: [], hasMore: false } as HostSessionFollowFrame;
      for (const frame of frames) {
        if (signal.aborted) return;
        yield frame;
      }
    },
  }), prompts);
  const agent = new InProcessDshAgent({ controller: host, workDir: WORK, log: (line) => logs.push(line) });
  t.after(() => agent.dispose());
  return { agent, logs, prompts };
}

function enableFakeTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
}

function cascadeFrames(body: string, detail = '北京今天晴'): HostSessionFollowFrame[] {
  return [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'tool/call', { turn: 1, callId: 'sub-1', name: 'subagent_fork', arguments: {} }),
    event(3, 'subagent/catalog', { turn: 1, childId: 'child-a' }),
    event(4, 'subagent.finished', {
      parentSessionId: SESSION, childSessionId: 'child-a', lastAssistantMessage: detail,
    }),
    event(5, 'user/message', { turn: 1, source: { kind: 'subagent-settled', senderSessionId: 'child-a' } }),
    assistant(6, body),
    event(7, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ];
}

function isFrameType(frame: HostSessionFollowFrame, type: string): boolean {
  return frame.type === 'event'
    && typeof frame.event === 'object'
    && frame.event !== null
    && Reflect.get(frame.event, 'type') === type;
}

function cascadingAgent(t: TestContext, frames: readonly HostSessionFollowFrame[]): InProcessDshAgent {
  let settleObserved!: () => void;
  const settled = new Promise<void>((resolve) => { settleObserved = resolve; });
  let followCount = 0;
  const host = controller((_request, signal) => {
    const watcher = followCount++ === 0;
    const script = watcher ? frames.slice(0, 4) : frames;
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'snapshot', cursor: 0, records: [], hasMore: false } as HostSessionFollowFrame;
        for (const frame of script) {
          if (!watcher && isFrameType(frame, 'turn/end')) await settled;
          if (signal.aborted) return;
          yield frame;
          if (watcher && isFrameType(frame, 'subagent.finished')) settleObserved();
        }
        if (watcher && !signal.aborted) {
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        }
      },
    };
  });
  const agent = new InProcessDshAgent({ controller: host, workDir: WORK, watchSpontaneous: true });
  t.after(() => agent.dispose());
  return agent;
}

function assertWebSilentTerminal(ledger: InMemoryBackgroundTaskLedgerV2): void {
  const tasks = ledger.list();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.silent, true);
  assert.equal(tasks[0]?.attempts[0]?.state, 'completed');
  assert.equal(tasks[0]?.attempts[0]?.binding?.asyncTargetId, 'child-a');
  assert.deepEqual(ledger.outbox.listAll(), []);
}

function assertWarnings(logs: readonly string[], where: string, count: number): void {
  const warnings = logs.filter((line) => line.includes('legacy_async_marker_stripped'));
  assert.equal(warnings.length, count);
  for (const warning of warnings) assert.match(warning, new RegExp(`⚠ legacy_async_marker_stripped where=${where}(?:\\s|$)`));
}

test('T-A12 Web Cascade 使用审计帧序列，U2 不再因正文静默收编，2500ms 正常回退', OPTIONS, async (t) => {
  enableFakeTimers(t);
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const agent = cascadingAgent(t, cascadeFrames('北京今天晴'));
  const bridge = new CascadeLedgerBridge({ ledger, inner: agent });
  const cascade = wrapCascadeWithLedger(agent, bridge);
  t.after(() => bridge.dispose());
  const openings: string[] = [];
  const reports: string[] = [];
  cascade.setAnnouncer?.((speech) => { reports.push(speech); openings.push(speech); });

  const reply = await cascade.reply('查一下北京天气');
  openings.push(reply.speech);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-a');
  assert.equal((reply as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, true);
  await flush();
  assert.deepEqual(openings, ['北京今天晴']);
  assert.deepEqual(reports, []);
  assert.equal(ledger.list()[0]?.silent, false);

  t.mock.timers.tick(2_501);
  await flush();
  assert.deepEqual(openings, ['北京今天晴', '北京今天晴']);
  assert.deepEqual(reports, ['北京今天晴']);
  assert.equal(ledger.list()[0]?.silent, false);
  assert.equal(ledger.outbox.listPending().length, 1);
});

test('T-A12 Web Cascade 空 speech 不标已消耗，仍走原生回退', OPTIONS, async (t) => {
  enableFakeTimers(t);
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const fallback = '空正文目标的原生终局。';
  const agent = cascadingAgent(t, cascadeFrames('', fallback));
  const bridge = new CascadeLedgerBridge({ ledger, inner: agent });
  const cascade = wrapCascadeWithLedger(agent, bridge);
  t.after(() => bridge.dispose());
  const openings: string[] = [];
  const reports: string[] = [];
  cascade.setAnnouncer?.((speech) => { reports.push(speech); openings.push(speech); });

  const reply = await cascade.reply('查一下北京天气');
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-a');
  assert.equal(reply.speech, '');
  assert.equal((reply as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, undefined);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
  await flush();
  assert.deepEqual(openings, []);
  assert.deepEqual(reports, []);

  t.mock.timers.tick(2_501);
  await flush();
  assert.deepEqual(openings, [fallback]);
  assert.deepEqual(reports, [fallback]);
  assert.equal(ledger.list()[0]?.silent, false);
});

for (const type of ['subagent/catalog', 'job/registered', 'send_message'] as const) {
  for (const body of ['', '第一条完整结论。']) {
    test(`I-A8/I-A2/I-A3 T-A9 Web 宿主目标与正文 ${type} ${JSON.stringify(body)}`, OPTIONS, async (t) => {
      const target = type === 'job/registered' ? 'job-a' : 'child-a';
      const dispatch = type === 'send_message'
        ? [event(2, 'tool/call', { turn: 1, callId: 'send-a', name: 'send_message', arguments: { agent_id: target } }),
          event(3, 'tool/result', { turn: 1, callId: 'send-a', message: { toolCallId: 'send-a' }, accepted: true })]
        : [event(2, type, type === 'job/registered' ? { jobId: target } : { childId: target })];
      const { agent, logs } = foreground(t, [event(1, 'turn/start', { turn: 1 }), ...dispatch,
        assistant(4, body), event(5, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
      const reply = await agent.reply('核实资料');
      assert.equal(reply.asyncDispatched, true);
      assert.equal(reply.asyncTargetId, target);
      assert.equal(reply.asyncKind, type === 'job/registered' ? 'job' : 'continuable_subagent');
      assert.equal(reply.speech, body);
      if (body !== '') assert.equal(reply.text, body);
      assertWarnings(logs, 'web.view', 0);
    });
  }
}

for (const marker of MARKERS) {
  test(`I-A8/I-A4 T-A7 Web 无目标残留标记显式失败 ${marker}`, OPTIONS, async (t) => {
    const { agent, logs, prompts } = foreground(t, [event(1, 'turn/start', { turn: 1 }),
      assistant(2, marker), event(3, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
    await assert.rejects(agent.reply('核实资料'), { message: '清洗后没有可朗读的内容' });
    assert.equal(prompts.length, 1);
    assertWarnings(logs, 'web.view', 1);
  });

  test(`T-A7/T-A9 Web 普通前台尾步覆盖后显式失败 ${marker}`, OPTIONS, async (t) => {
    const { agent } = foreground(t, [event(1, 'turn/start', { turn: 1 }), assistant(2, '先前正文。'),
      assistant(3, marker), event(4, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
    await assert.rejects(agent.reply('核实资料'), { message: '清洗后没有可朗读的内容' });
  });
}

test('I-A12 Web 普通前台实质正文沿用最后一步', OPTIONS, async (t) => {
  const { agent } = foreground(t, [event(1, 'turn/start', { turn: 1 }), assistant(2, '先前正文。'),
    assistant(3, '后发替换正文。'), event(4, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
  const reply = await agent.reply('核实资料');
  assert.equal(reply.text, '后发替换正文。');
  assert.equal(reply.speech, '后发替换正文。');
  assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
});

for (const marker of ['', ...MARKERS]) {
  test(`T-A3 Web view 清洗正文并告警 ${marker}`, OPTIONS, async (t) => {
    const { agent, logs } = foreground(t, [event(1, 'turn/start', { turn: 1 }),
      assistant(2, `已核实${marker}结果。`), event(3, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
    const reply = await agent.reply('结果呢');
    assert.equal(reply.speech, '已核实结果。');
    assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
    assertWarnings(logs, 'web.view', marker === '' ? 0 : 1);
  });
}

for (const scope of ['notice', 'envelope'] as const) {
  for (const tail of EMPTY_BODIES) {
    test(`I-A8/I-A11 T-A9 Web 前台尾步保护 ${scope} ${JSON.stringify(tail)}`, OPTIONS, async (t) => {
      const body = scope === 'envelope' ? ENVELOPE : '已核实的完整结论。';
      const frames = [event(1, 'turn/start', { turn: 1 }), assistant(2, body)];
      if (scope === 'notice') frames.push(event(3, 'user/message', {
        turn: 1, source: { kind: 'agent-message', senderSessionId: 'child-a' },
      }));
      frames.push(assistant(4, tail), event(5, 'turn/end', { turn: 1, reason: { kind: 'stop' } }));
      const { agent } = foreground(t, frames);
      const reply = await agent.reply('核实资料');
      assert.equal(reply.text, body);
      assert.ok(reply.speech.includes('已核实的'));
      assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
    });
  }
}

/** send 的完成点是宿主流请求下一帧，保证上一批的终态已经被 watcher 消费。 */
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
      yield { type: 'snapshot', cursor: 100, records: [], hasMore: false };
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

async function watcher(t: TestContext, connected = true, awaitingSpeech = false) {
  const feed = new WatcherFeed();
  const logs: string[] = [];
  const announced: Array<{ speech: string; emotion?: string; meta?: AnnounceMeta }> = [];
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const ref = ledger.create({ query: '核实资料', source: 'tool_call', silent: false, dshSessionId: SESSION });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent', asyncTargetId: 'child-a', childId: 'child-a',
    parentSessionId: SESSION, dshSessionId: SESSION, delegated: true,
  });
  if (awaitingSpeech) {
    settleNativeCandidateToLedger(ledger, {
      targetId: 'child-a', kind: 'continuable_subagent', status: 'completed', detail: '保留的原生终局。',
    });
    assert.equal(findAwaitingSpeechCandidates(ledger)[0]?.taskId, ref.taskId);
  }
  const agent = new InProcessDshAgent({
    controller: controller((_request, signal) => feed.stream(signal)), workDir: WORK,
    watchSpontaneous: true, ledger, log: (line) => logs.push(line),
  });
  t.after(() => agent.dispose());
  if (connected) agent.setAnnouncer((speech, emotion, meta) => announced.push({
    speech,
    ...(emotion === undefined ? {} : { emotion }),
    meta,
  }));
  await agent.ensureSession();
  return { feed, logs, announced, ledger, agent };
}

function origin(seq: number): HostSessionFollowFrame {
  return event(seq, 'user/message', { turn: 1, source: { kind: 'agent-message', senderSessionId: 'child-a' } });
}

test('I-A19 T-A14 Web watcher 多步保留情绪头并播报天气晴', OPTIONS, async (t) => {
  const { feed, announced } = await watcher(t);
  await feed.send([
    event(101, 'turn/start', { turn: 1 }),
    origin(102),
    assistant(103, '[开心]'),
    event(104, 'step/end', { step: 1 }),
    event(105, 'step/start', { step: 2 }),
    assistant(106, '天气晴'),
    event(107, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ]);
  assert.deepEqual(announced.map(({ speech, emotion }) => ({ speech, emotion })), [
    { speech: '天气晴', emotion: 'happy' },
  ]);
});

for (const body of EMPTY_BODIES) {
  for (const reason of ['stop', 'error'] as const) {
    for (const connected of [true, false]) {
      test(`I-A8/I-A6 T-A4/T-A5/T-A9 Web 回调零写入 ${reason} ${connected ? '在线' : '离线'} ${JSON.stringify(body)}`, OPTIONS, async (t) => {
        const { feed, logs, announced, ledger } = await watcher(t, connected, true);
        const before = structuredClone(ledger.list());
        const seq = ledger.ledgerSeq;
        await feed.send([event(101, 'turn/start', { turn: 1 }), origin(102), assistant(103, body),
          event(104, 'turn/end', { turn: 1, reason: { kind: reason, ...(reason === 'error' ? { message: 'slice-a-error' } : {}) } })]);
        assert.deepEqual(announced, []);
        assert.equal(ledger.ledgerSeq, seq);
        assert.deepEqual(ledger.list(), before);
        assert.deepEqual(ledger.outbox.listAll(), []);
        assert.equal(findAwaitingSpeechCandidates(ledger).length, 1);
        const noops = logs.filter((line) => line.includes('callback_turn_empty_noop'));
        assert.equal(noops.length, reason === 'stop' ? 1 : 0);
        for (const noop of noops) assert.ok(noop.includes(`callback_turn_empty_noop session=${SESSION}`));
      });
    }
  }
}

for (const tail of EMPTY_BODIES) {
  for (const stepBoundary of [false, true]) {
    test(`I-A8/I-A11 T-A9 Web watcher 多步保护 ${stepBoundary ? '跨步' : '同一步'} ${JSON.stringify(tail)}`, OPTIONS, async (t) => {
      const { feed, announced } = await watcher(t);
      const frames = [event(101, 'turn/start', { turn: 1 }), origin(102), assistant(103, '[开心]已核实的完整结论。')];
      if (stepBoundary) frames.push(event(104, 'step/end', { step: 1 }), event(105, 'step/start', { step: 2 }));
      frames.push(assistant(106, tail), event(107, 'turn/end', { turn: 1, reason: { kind: 'stop' } }));
      await feed.send(frames);
      assert.equal(announced.length, 1);
      assert.equal(announced[0]?.speech, '已核实的完整结论。');
      assert.equal(announced[0]?.meta?.targetId, 'child-a');
    });
  }
}

for (const marker of ['', ...MARKERS]) {
  test(`T-A3 Web watcher 清洗正文并告警 ${marker}`, OPTIONS, async (t) => {
    const { feed, announced, logs } = await watcher(t);
    await feed.send([event(101, 'turn/start', { turn: 1 }), origin(102), assistant(103, `已核实${marker}结果。`),
      event(104, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
    assert.deepEqual(announced.map((item) => item.speech), ['已核实结果。']);
    assertWarnings(logs, 'web.watcher', marker === '' ? 0 : 1);
  });
}

for (const prefix of ['', '[开心]', '[原意: 查天气]']) {
  test(`I-A13 T-A8/T-A9 Web watcher 合法信封保留身份 ${JSON.stringify(prefix)}`, OPTIONS, async (t) => {
    const { feed, announced } = await watcher(t);
    await feed.send([event(101, 'turn/start', { turn: 1 }), origin(102), assistant(103, prefix),
      event(104, 'step/end', { step: 1 }), assistant(105, ENVELOPE),
      event(106, 'step/end', { step: 2 }), assistant(107, ''),
      event(108, 'turn/end', { turn: 1, reason: { kind: 'stop' } })]);
    assert.equal(announced.length, 1);
    assert.equal(announced[0]?.speech, '已核实的结论。');
    assert.equal(announced[0]?.meta?.taskId, 'task-a');
    assert.equal(announced[0]?.meta?.attemptId, 'attempt-a');
    assert.equal(announced[0]?.meta?.childId, 'child-a');
  });
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'voice') return [];
    const file = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : entry.name.endsWith('.ts') ? [file] : [];
  });
}

test('I-A10 A-S1.3/A-S1.4/A-S5.4 Web 删除标签判据且只在规定入口引用清洗接口', () => {
  const directory = fileURLToPath(new URL('../src/', import.meta.url));
  for (const file of sourceFiles(directory)) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /ASYNC[\]】]|\bisAsyncTagOnly\b/u, relative(directory, file));
    if (/\b(?:stripLegacyAsyncMarker|containsLegacyAsyncMarker)\b/u.test(source)) {
      assert.equal(relative(directory, file).replaceAll('\\', '/'), 'in-process-agent.ts');
    }
  }
});

test('I-A10 A-S5.4 Web 清洗接口只由 view 和 watcher 日志入口调用', () => {
  const file = new URL('../src/in-process-agent.ts', import.meta.url);
  const source = ts.createSourceFile('in-process-agent.ts', readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && /^(?:stripLegacyAsyncMarker|containsLegacyAsyncMarker)$/u.test(node.expression.text)) {
      let owner = '';
      for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
        if (ts.isMethodDeclaration(parent) && ts.isIdentifier(parent.name)) { owner = parent.name.text; break; }
        if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) { owner = parent.name.text; break; }
      }
      assert.ok(owner === 'toView' || owner === 'emitWatcherTurn', `${owner} 越过清洗调用边界`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
});
