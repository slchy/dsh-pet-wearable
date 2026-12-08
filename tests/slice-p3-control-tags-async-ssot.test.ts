import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import {
  BackgroundTaskBus,
  isAsyncDispatchTag as busIsAsyncDispatchTag,
  parseCanonicalUserTag as busParseCanonicalUserTag,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  ASYNC_HANDOFF_TAG,
  CANONICAL_USER_TAG,
  endsWithDanglingPrefix,
  hasSubstantivePrefix,
  isAsyncDispatchTag,
  normalizeForSubsumption,
  parseCanonicalUserTag,
  splitLeadingControlTags,
  stripDuplicateLeadingEmotion,
  tailSubsumesPrefix,
} from '../src/control-tags.ts';
import { DshError, DshSession } from '../src/session.ts';
import { LiveSideband } from '../src/session/live-sideband.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import { SupersededStore } from '../src/session/superseded.ts';
import type { AskResult, AsyncDispatchTarget } from '../src/session/types.ts';
import { SubagentContinuationAdapter } from '../src/subagent-continuation.ts';

const SESSION_ID = 'slice-p3-session';

const SPLIT_CASES = [
  {
    label: '情绪头在原意头前',
    text: '[开心][原意: 查进度]\n正文',
    expected: {
      header: '[开心][原意: 查进度]\n',
      emotionHeader: '[开心]',
      canonicalHeader: '[原意: 查进度]\n',
      canonicalUser: '查进度',
      emotion: 'happy',
      hasEmotion: true,
      body: '正文',
    },
  },
  {
    label: '原意头在情绪头前',
    text: '[原意: 查进度]\n[得意]正文',
    expected: {
      header: '[原意: 查进度]\n[得意]',
      emotionHeader: '[得意]',
      canonicalHeader: '[原意: 查进度]\n',
      canonicalUser: '查进度',
      emotion: 'proud',
      hasEmotion: true,
      body: '正文',
    },
  },
  {
    label: '全角原意头',
    text: '【原意：全角原意】正文',
    expected: {
      header: '【原意：全角原意】',
      emotionHeader: '',
      canonicalHeader: '【原意：全角原意】',
      canonicalUser: '全角原意',
      emotion: 'calm',
      hasEmotion: false,
      body: '正文',
    },
  },
  {
    label: '仅情绪头',
    text: '[生气]正文',
    expected: {
      header: '[生气]',
      emotionHeader: '[生气]',
      canonicalHeader: '',
      emotion: 'angry',
      hasEmotion: true,
      body: '正文',
    },
  },
  {
    label: '仅原意头',
    text: '[原意: 仅原意]\n正文',
    expected: {
      header: '[原意: 仅原意]\n',
      emotionHeader: '',
      canonicalHeader: '[原意: 仅原意]\n',
      canonicalUser: '仅原意',
      emotion: 'calm',
      hasEmotion: false,
      body: '正文',
    },
  },
  {
    label: '空原意头',
    text: '[原意:   ]\n正文',
    expected: {
      header: '[原意:   ]\n',
      emotionHeader: '',
      canonicalHeader: '[原意:   ]\n',
      emotion: 'calm',
      hasEmotion: false,
      body: '正文',
    },
  },
  {
    label: '只有情绪标签且无正文',
    text: '[开心]',
    expected: {
      header: '[开心]',
      emotionHeader: '[开心]',
      canonicalHeader: '',
      emotion: 'happy',
      hasEmotion: true,
      body: '',
    },
  },
  {
    label: '只有原意标签且无正文',
    text: '[原意: 查进度]',
    expected: {
      header: '[原意: 查进度]',
      emotionHeader: '',
      canonicalHeader: '[原意: 查进度]',
      canonicalUser: '查进度',
      emotion: 'calm',
      hasEmotion: false,
      body: '',
    },
  },
  {
    label: '无控制标签',
    text: '普通正文',
    expected: {
      header: '',
      emotionHeader: '',
      canonicalHeader: '',
      emotion: 'calm',
      hasEmotion: false,
      body: '普通正文',
    },
  },
  {
    label: '空字符串',
    text: '',
    expected: {
      header: '',
      emotionHeader: '',
      canonicalHeader: '',
      emotion: 'calm',
      hasEmotion: false,
      body: '',
    },
  },
] as const;

for (const { label, text, expected } of SPLIT_CASES) {
  test(`P3.1 splitLeadingControlTags ${label}`, () => {
    assert.deepEqual(splitLeadingControlTags(text), expected);
  });
}

test('P3.1 BackgroundTaskBus 原样再导出共享解析函数', () => {
  assert.strictEqual(busParseCanonicalUserTag, parseCanonicalUserTag);
  assert.strictEqual(busIsAsyncDispatchTag, isAsyncDispatchTag);
});

test('P3.1 共享正则公开导出并匹配控制标签', () => {
  assert.ok(ASYNC_HANDOFF_TAG instanceof RegExp);
  assert.ok(CANONICAL_USER_TAG instanceof RegExp);
  assert.equal(ASYNC_HANDOFF_TAG.test('[ASYNC]'), true);
  assert.equal(ASYNC_HANDOFF_TAG.test('[ASYNC] 额外说明'), false);
  assert.equal(CANONICAL_USER_TAG.exec('[原意: 查进度]\n正文')?.[1], '查进度');
});

for (const { text, expected } of [
  {
    text: '[原意: 查进度]\n正文',
    expected: { canonicalUser: '查进度', body: '正文' },
  },
  {
    text: '【原意：全角原意】正文',
    expected: { canonicalUser: '全角原意', body: '正文' },
  },
  {
    text: '[原意:   ]\n正文',
    expected: { body: '正文' },
  },
  {
    text: '普通正文',
    expected: { body: '普通正文' },
  },
]) {
  test(`P3.1 原意提取与总线兼容导出的行为一致（${JSON.stringify(text)}）`, () => {
    assert.deepEqual(parseCanonicalUserTag(text), expected, text);
    assert.deepEqual(busParseCanonicalUserTag(text), expected, text);
  });
}

const ASYNC_TAG_CASES = [
  '[ASYNC]',
  '【ASYNC】',
  '[开心][ASYNC]',
  '[原意: 查进度]\n\n[ASYNC]',
  '[开心][原意: 查进度]\n[ASYNC]',
  '[原意: 查进度]\n[开心][ASYNC]',
];

for (const text of ASYNC_TAG_CASES) {
  test(`P3.1 异步标记支持可选控制头（${JSON.stringify(text)}）`, () => {
    assert.equal(isAsyncDispatchTag(text), true, text);
    assert.equal(busIsAsyncDispatchTag(text), true, text);
  });
}

for (const text of [
  '[原意: 查进度]\n已经查到结果',
  '[ASYNC] 额外说明',
  '[开心][ASYNC] 额外说明',
]) {
  test(`P3.1 实质正文不归为纯异步标记（${JSON.stringify(text)}）`, () => {
    assert.equal(isAsyncDispatchTag(text), false, text);
    assert.equal(busIsAsyncDispatchTag(text), false, text);
  });
}

test('P3.1 控制头拆解区分实质正文与只有标签的前缀', () => {
  assert.equal(hasSubstantivePrefix('[开心][原意: 查进度]\n'), false);
  assert.equal(hasSubstantivePrefix('[原意: 查进度]\n已经找到结果'), true);
  assert.equal(hasSubstantivePrefix('普通正文'), true);
});

test('P3.1 悬空系词与悬空标点可识别', () => {
  assert.equal(endsWithDanglingPrefix('新版答案是。'), true);
  assert.equal(endsWithDanglingPrefix('答案是：'), true);
  assert.equal(endsWithDanglingPrefix('因为，'), true);
  assert.equal(endsWithDanglingPrefix('完整答案已经给出。'), false);
  assert.equal(endsWithDanglingPrefix(''), false);
});

test('P3.1 包含比较归一全角字符、空白、标点与符号', () => {
  assert.equal(normalizeForSubsumption('ＡＢＣ ＋ １２，测试！'), 'abc12测试');
  assert.equal(tailSubsumesPrefix('ＡＢ C。', 'abc 结果！'), true);
  assert.equal(tailSubsumesPrefix('版本', '版 本。'), false);
  assert.equal(tailSubsumesPrefix('', '完整正文'), false);
  assert.equal(tailSubsumesPrefix('，。', '完整正文'), false);
  assert.equal(tailSubsumesPrefix('相同正文', '相同正文'), false);
  assert.equal(tailSubsumesPrefix('原始结论', '另一条不同的结论'), false);
  assert.equal(tailSubsumesPrefix('ff', 'ﬃ'), false);
});

test('P3.1 只剥离重复情绪标签并保留原意头与普通方括号', () => {
  assert.equal(stripDuplicateLeadingEmotion('[开心]', '[开心]你好'), '你好');
  assert.equal(
    stripDuplicateLeadingEmotion('[开心]', '[原意: 查进度]\n[开心]已经找到'),
    '[原意: 查进度]\n已经找到',
  );
  assert.equal(stripDuplicateLeadingEmotion('[开心]', '[开心][平静]你好'), '你好');
  assert.equal(stripDuplicateLeadingEmotion('[开心]', '[编号]42'), '[编号]42');
  assert.equal(stripDuplicateLeadingEmotion('[开心]', '[笑]你好'), '[笑]你好');
  assert.equal(stripDuplicateLeadingEmotion('', '[开心]你好'), '[开心]你好');
  assert.equal(stripDuplicateLeadingEmotion('[笑]', '[开心]你好'), '[开心]你好');
});

for (const path of [
  '../src/agent.ts',
  '../src/session/turn-router.ts',
  '../src/background-task-bus.ts',
  '../src/subagent-continuation.ts',
]) {
  test(`P3.1 ${path} 不保留重复控制正则且复用共享模块`, async () => {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    const duplicateDefinitions = /\bconst\s+(?:CANONICAL_USER_TAG|ASYNC_HANDOFF_TAG|ASYNC_DISPATCH_TAG|ASYNC_ONLY|DANGLING_PREFIX_TAIL|SPONTANEOUS_DANGLING_TAIL)\s*=/u;
    assert.equal(duplicateDefinitions.exec(source)?.[0], undefined, path);
    assert.match(source, /from\s*['"]\.{1,2}\/control-tags\.ts['"]/u);
  });
}

test('P3.1 共享控制标签模块的依赖限定为 emotion', async () => {
  const controlTags = await readFile(new URL('../src/control-tags.ts', import.meta.url), 'utf8');
  const imports = [...controlTags.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/gu)];
  assert.ok(imports.length > 0);
  for (const match of imports) {
    assert.equal(match[1], './emotion.ts');
  }
});

function askResult(text: string, extra: Partial<AskResult> = {}): AskResult {
  return {
    text,
    sessionId: SESSION_ID,
    usage: null,
    durationMs: 1,
    resumed: true,
    ...extra,
  };
}

function makeVoice(t: TestContext, result: AskResult) {
  const session = new DshSession({ workDir: '.' });
  const ask = t.mock.method(
    session,
    'ask',
    async (..._args: Parameters<DshSession['ask']>): Promise<AskResult> => result,
  );
  const outbox = new InMemoryAnnouncementOutbox();
  const agent = new VoiceAgent(session, () => {}, outbox);
  t.after(() => {
    agent.dispose();
    session.stop();
  });
  return { agent, ask, session, outbox };
}

test('P3.1 VoiceAgent.onAnnounce 静默丢弃带原意头的异步标记', (t) => {
  const { agent, session, outbox } = makeVoice(t, askResult(''));
  const spoken: string[] = [];
  agent.setAnnouncer((speech) => spoken.push(speech));
  assert.ok(session.onAnnounce);

  session.onAnnounce('[原意: 查进度]\n[ASYNC]');

  assert.deepEqual(spoken, []);
  agent.setAnnouncer(null);
  session.onAnnounce('[原意: 查进度]\n[ASYNC]');
  assert.deepEqual(outbox.listPending(), []);
});

test('P3.1 BackgroundTaskBus 将带原意头的异步回调作为控制标记丢弃', (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const reports: unknown[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { throw new Error('异步标记不能启动本地任务'); } },
    onReport: (report) => reports.push(report),
  });
  t.after(() => bus.dispose());
  const handle = bus.adoptDispatched({ query: '查进度', source: 'tool_call' }, {
    taskId: 'task-1',
    attemptId: 'attempt-1',
    asyncTargetId: 'research-child',
    asyncChildId: 'child-1',
    asyncParentSessionId: SESSION_ID,
    asyncKind: 'continuable_subagent',
  });

  bus.ingestExternalAnnouncement(
    '[原意: 查进度]\n[ASYNC]',
    undefined,
    undefined,
    'research-child',
    { taskId: handle.taskId, attemptId: handle.attemptId, childId: 'child-1', targetId: 'research-child' },
  );

  const attempt = ledger.get(handle.taskId)?.attempts.find((entry) => entry.attemptId === handle.attemptId);
  assert.ok(attempt);
  assert.equal(attempt.state, 'running');
  assert.equal(attempt.result, undefined);
  assert.deepEqual(ledger.outbox.listPending(), []);
  assert.deepEqual(reports, []);
});

test('P3.1 SubagentContinuationAdapter 接受带原意头的异步交接回执', async () => {
  const adapter = new SubagentContinuationAdapter({
    async resumeForContinuation(parentSessionId) {
      return { sessionId: parentSessionId, resumed: true, leaseId: 'lease-1' };
    },
    async askContinuation() {
      return {
        text: '[原意: 查考据]\n[ASYNC]',
        sessionId: SESSION_ID,
        resumed: true,
        toolReceipts: [{
          name: 'send_message',
          targetId: 'child-1',
          resultObserved: true,
        }],
      };
    },
  });

  const result = await adapter.continue({
    taskId: 'task-1',
    oldAttemptId: 'attempt-old',
    newAttemptId: 'attempt-new',
    childId: 'child-1',
    parentSessionId: SESSION_ID,
    query: '查考据',
    reason: 'user_retry',
  });

  assert.deepEqual(result, { outcome: 'accepted', targetId: 'child-1' });
});

interface HostEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

interface SdkScenario {
  readonly events?: readonly HostEvent[];
  readonly notices?: readonly { readonly method: string; readonly params: Record<string, unknown> }[];
  readonly text?: string;
}

function mockSdk(t: TestContext, scenario: SdkScenario = {}): void {
  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SupersededStore.prototype, 'collect', () => {});
  t.mock.method(
    DshSession.prototype as unknown as { readSession(): string },
    'readSession',
    () => SESSION_ID,
  );
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const send = (frame: object) => stdout.emit(
      'data',
      Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`),
    );
    const stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(line: string) {
        const { id, method, params } = JSON.parse(line) as {
          id: number;
          method: string;
          params: { sessionId?: string };
        };
        switch (method) {
          case 'initialize':
          case 'session/fork':
          case 'session/resume':
            send({ id, result: { sessionId: params.sessionId } });
            break;
          case 'session/cancel':
            send({ id, error: { code: -32601, message: 'unknown method' } });
            break;
          case 'session/prompt': {
            const { sessionId } = params;
            const status = (value: string) => send({
              method: 'session.status',
              params: { sessionId, status: value },
            });
            let seq = 0;
            const event = (type: string, data: Record<string, unknown> = {}) => send({
              method: 'session.event',
              params: { sessionId, event: { type, seq: ++seq, data } },
            });

            send({ id, result: {} });
            status('running');
            event('turn/start', { turn: 1 });
            for (const hostEvent of scenario.events ?? []) {
              event(hostEvent.type, hostEvent.data);
            }
            for (const notice of scenario.notices ?? []) {
              send(notice);
            }
            if (scenario.text !== undefined) {
              event('assistant/message', {
                turn: 1,
                message: { content: [{ type: 'text', text: scenario.text }] },
              });
            }
            event('turn/end', { turn: 1, reason: { kind: 'completed' } });
            status('idle');
            break;
          }
          case 'shutdown':
            stdin.end();
            break;
          default:
            assert.fail(`假 SDK 收到未知 RPC ${method}`);
        }
      },
      end() {
        if (!stdin.writable) return;
        stdin.writable = false;
        child.emit('close', 0);
      },
    });
    return Object.assign(child, {
      stdin,
      stdout,
      stderr: null,
      kill() { stdin.end(); return true; },
    }) satisfies DshChild;
  });
}

const CHILD_DISPATCHES = [
  { targetId: 'child-1', childId: 'child-1', parentSessionId: SESSION_ID, kind: 'continuable_subagent' },
  { targetId: 'child-2', childId: 'child-2', parentSessionId: SESSION_ID, kind: 'continuable_subagent' },
] as const;

const SDK_DISPATCH_CASES: readonly {
  readonly label: string;
  readonly scenario: SdkScenario;
  readonly expected: readonly AsyncDispatchTarget[];
}[] = [
  {
    label: '单 child',
    scenario: { events: [{ type: 'subagent/catalog', data: { childId: 'child-1' } }] },
    expected: [CHILD_DISPATCHES[0]],
  },
  {
    label: '多个 child 并去重',
    scenario: {
      events: [
        { type: 'subagent/catalog', data: { childId: 'child-1' } },
        { type: 'subagent/catalog', data: { childId: 'child-2' } },
        { type: 'subagent/catalog', data: { childId: 'child-1' } },
      ],
    },
    expected: CHILD_DISPATCHES,
  },
  {
    label: '单 job',
    scenario: { events: [{ type: 'job/registered', data: { jobId: 'job-1' } }] },
    expected: [{ targetId: 'job-1', kind: 'job' }],
  },
  {
    label: 'subagent.started',
    scenario: {
      notices: [{
        method: 'subagent.started',
        params: { parentSessionId: SESSION_ID, childSessionId: 'child-1' },
      }],
    },
    expected: [CHILD_DISPATCHES[0]],
  },
  {
    label: '成功 send_message',
    scenario: {
      events: [
        {
          type: 'tool/call',
          data: { turn: 1, name: 'send_message', callId: 'send-1', targetId: 'child-1' },
        },
        {
          type: 'tool/result',
          data: { turn: 1, callId: 'send-1', accepted: true, isError: false },
        },
      ],
    },
    expected: [CHILD_DISPATCHES[0]],
  },
];

for (const { label, scenario, expected } of SDK_DISPATCH_CASES) {
  for (const text of [undefined, '[ASYNC]']) {
    test(`P3.2 SDK ${text === undefined ? '空正文' : '控制标记'}轮返回宿主 asyncDispatches（${label}）`, async (t) => {
      mockSdk(t, { ...scenario, text });
      const session = new DshSession({ workDir: '.', mode: 'sdk', timeoutMs: 1_000 });
      t.after(() => session.stop());

      const result = await session.ask('查询进度');

      assert.equal(result.text, text ?? '');
      assert.deepEqual(result.asyncDispatches, expected);
      if (expected.length === 1) {
        assert.equal(result.asyncTargetId, expected[0]?.targetId);
        assert.equal(result.asyncChildId, expected[0]?.childId);
        assert.equal(result.asyncKind, expected[0]?.kind);
        assert.equal(
          result.asyncParentSessionId,
          expected[0]?.kind === 'continuable_subagent' ? SESSION_ID : undefined,
        );
      } else {
        assert.equal(result.asyncTargetId, undefined);
        assert.equal(result.asyncChildId, undefined);
        assert.equal(result.asyncKind, undefined);
        assert.equal(result.asyncParentSessionId, undefined);
      }
    });
  }
}

test('P3.2 无宿主派发且无 assistant/message 的正常 SDK 轮仍报 empty_answer', async (t) => {
  mockSdk(t);
  const session = new DshSession({ workDir: '.', mode: 'sdk', timeoutMs: 1_000 });
  t.after(() => session.stop());

  await assert.rejects(session.ask('查询进度'), (error: unknown) => {
    assert.ok(error instanceof DshError);
    assert.equal(error.kind, 'empty_answer');
    return true;
  });
});

const ASYNC_DISPATCHES = [
  { targetId: 'research-child', childId: 'child-1', parentSessionId: SESSION_ID, kind: 'continuable_subagent' },
] as const;

const OBSERVED_TARGET_CASES = [
  {
    label: '完整宿主目标',
    metadata: {
      asyncDispatches: ASYNC_DISPATCHES,
      asyncTargetId: 'research-child',
      asyncChildId: 'child-1',
      asyncParentSessionId: SESSION_ID,
      asyncKind: 'continuable_subagent',
    },
  },
  {
    label: '仅单目标 ID',
    metadata: { asyncTargetId: 'research-job', asyncKind: 'job' },
  },
  {
    label: '仅子会话 ID',
    metadata: { asyncChildId: 'child-only-1' },
  },
  {
    label: '仅派发列表',
    metadata: { asyncDispatches: ASYNC_DISPATCHES },
  },
] as const;

for (const { label, metadata } of OBSERVED_TARGET_CASES) {
  for (const text of ['', '[开心] ', '[原意: 查考据]\n', '[开心][原意: 查考据]\n']) {
    test(`P3.3 无正文异步移交仅询问一次（${label} / ${JSON.stringify(text)}）`, async (t) => {
      const { agent, ask } = makeVoice(t, askResult(text, metadata));

      const reply = await agent.reply('查考据');

      assert.equal(ask.mock.callCount(), 1);
      assert.equal(reply.text, '');
      assert.equal(reply.speech, '');
      assert.equal(reply.asyncDispatched, true);
      assert.equal(reply.emotion, text.includes('[开心]') ? 'happy' : 'calm');
      for (const [key, value] of Object.entries(metadata)) {
        assert.deepEqual(reply[key as keyof AskResult], value, key);
      }
    });
  }
}

test('P3.3 有宿主派发时保留实质正文并透传目标', async (t) => {
  const text = '[平静] 先告诉你第一条结论，剩下两条后台继续查。';
  const { agent, ask } = makeVoice(t, askResult(text, { asyncDispatches: ASYNC_DISPATCHES }));

  const reply = await agent.reply('查考据');

  assert.equal(ask.mock.callCount(), 1);
  assert.equal(reply.speech, '先告诉你第一条结论，剩下两条后台继续查。');
  assert.notEqual(reply.asyncDispatched, true);
  assert.deepEqual(reply.asyncDispatches, ASYNC_DISPATCHES);
});

for (const text of ['', '[开心] ']) {
  test(`P3.3 无宿主目标的空正文仍拒绝输出（${JSON.stringify(text)}）`, async (t) => {
    const { agent, ask } = makeVoice(t, askResult(text));

    await assert.rejects(agent.reply('查考据'), { message: '清洗后没有可朗读的内容' });

    assert.equal(ask.mock.callCount(), 1);
  });
}

for (const { label, metadata } of OBSERVED_TARGET_CASES) {
  test(`P3.3 畸形任务结果信封仍 fail-closed 并附带宿主目标（${label}）`, async (t) => {
    const { agent, ask } = makeVoice(
      t,
      askResult('【TASK_RESULT】\ntaskId=missing-fields', metadata),
    );

    await assert.rejects(agent.reply('查考据'), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, '任务结果信封不合法');
      for (const [key, value] of Object.entries(metadata)) {
        assert.deepEqual(Reflect.get(error, key), value, key);
      }
      return true;
    });

    assert.equal(ask.mock.callCount(), 1);
  });
}
