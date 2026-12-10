import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type { BackgroundTaskReport } from '../src/providers.ts';
import { buildAgent } from '../src/runtime/providers-factory.ts';
import { DshError, DshSession } from '../src/session.ts';
import { LiveSideband } from '../src/session/live-sideband.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import { SupersededStore } from '../src/session/superseded.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import { classifySessionFrame } from '../src/session/types.ts';
import * as taskEnvelope from '../src/task-envelope.ts';
import {
  buildVoiceRuntimeConfig,
  resolveDshTurnTimeoutMs,
  type VoiceRuntimeOverrides,
} from '../src/voice-config.ts';

const SESSION_ID = 'slice-r1-session';
const ANSWER = '五点半。';
const ENVELOPE_METADATA = /TASK_RESULT|(?:taskId|attemptId|childId)=|<\/body>/iu;

function envelope(body: string, childId = 'c1'): string {
  return `【TASK_RESULT】\ntaskId=t1\nattemptId=a1\nchildId=${childId}\nbody=${body}`;
}

function voiceFixture(t: TestContext, text: string) {
  const session = new DshSession({ workDir: '.' });
  t.mock.method(session, 'ask', async () => ({
    text, sessionId: SESSION_ID, usage: null, durationMs: 1, resumed: true,
  }));
  const outbox = new InMemoryAnnouncementOutbox();
  const agent = new VoiceAgent(session, () => {}, outbox);
  t.after(() => { agent.dispose(); session.stop(); });
  return { agent, session, outbox };
}

async function assertCleanReply(t: TestContext, raw: string, expected: string): Promise<void> {
  const { agent } = voiceFixture(t, raw);
  const reply = await agent.reply('请告诉我结果');
  assert.doesNotMatch(reply.text, ENVELOPE_METADATA, 'reply.text');
  assert.doesNotMatch(reply.speech, ENVELOPE_METADATA, 'reply.speech');
  assert.equal(reply.text, expected);
  assert.equal(reply.speech, expected);
}

function ledgerFixture(t: TestContext) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { throw new Error('已移交的任务不能由本地执行'); } },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => bus.dispose());
  const targetId = 'host-child';
  const handle = bus.adoptDispatched({ query: '几点见面', source: 'tool_call' }, {
    taskId: 't1', attemptId: 'a1', asyncTargetId: targetId, asyncChildId: 'c1',
    asyncParentSessionId: SESSION_ID, asyncKind: 'continuable_subagent',
  });
  const attempt = () => {
    const record = ledger.get(handle.taskId)?.attempts.find((entry) => entry.attemptId === handle.attemptId);
    assert.ok(record, '账本中必须有可结算的 attempt');
    return record;
  };
  assert.equal(handle.taskId, 't1');
  assert.equal(handle.attemptId, 'a1');
  assert.equal(attempt().state, 'running');
  assert.equal(attempt().binding?.asyncTargetId, targetId);
  assert.equal(attempt().binding?.delegated, true);
  return { bus, targetId, attempt, reports, outbox: ledger.outbox };
}

const parseEnvelope = taskEnvelope.parseTaskResultEnvelope as (
  raw: string, opts?: { readonly allowEmptyChildId?: boolean },
) => ReturnType<typeof taskEnvelope.parseTaskResultEnvelope>;

test('S1.1 只有显式开启容错才接受空 childId', () => {
  const raw = envelope(`${ANSWER}</body>`, '');
  assert.deepEqual(parseEnvelope(raw, { allowEmptyChildId: true }), {
    taskId: 't1', attemptId: 'a1', childId: '', body: ANSWER,
  });
});

test('S1.1 默认解析及显式关闭容错均拒绝空 childId', () => {
  const raw = envelope(ANSWER, '');
  assert.equal(parseEnvelope(raw), null);
  assert.equal(parseEnvelope(raw, { allowEmptyChildId: false }), null);
});

test('S1.1 空 childId 容错仍要求固定字段顺序、完整身份头和合法正文', () => {
  const raw = envelope(ANSWER, '');
  for (const [label, invalid] of [
    ['顺序错误', raw.replace('taskId=t1\nattemptId=a1', 'attemptId=a1\ntaskId=t1')],
    ['缺少 childId 行', raw.replace('childId=\n', '')],
    ['空 taskId', raw.replace('taskId=t1', 'taskId=')],
    ['空 attemptId', raw.replace('attemptId=a1', 'attemptId=')],
    ['空 body', envelope('', '')],
    ['剥尾标签后没有正文', envelope('</body>', '')],
    ['正文含保留身份行', envelope(`${ANSWER}\n  taskId=other`, '')],
  ]) {
    assert.equal(parseEnvelope(invalid!, { allowEmptyChildId: true }), null, label);
  }
});

test('S1.1 同步 reply 只返回空 childId 信封的正文', async (t) => {
  await assertCleanReply(t, envelope(ANSWER, ''), ANSWER);
});

test('S1.1 自发回调拒绝空 childId，合法回调仍能播报', (t) => {
  const { agent, session, outbox } = voiceFixture(t, '');
  assert.ok(session.onAnnounce);
  const evidence = { targetId: 'host-child' };
  const announced: string[] = [];
  agent.setAnnouncer((speech) => { announced.push(speech); });
  session.onAnnounce(envelope(ANSWER, ''), evidence);
  assert.equal(announced.length, 0);
  agent.setAnnouncer(null);
  session.onAnnounce(envelope(ANSWER, ''), evidence);
  assert.deepEqual(outbox.listPending(), []);

  agent.setAnnouncer((speech) => { announced.push(speech); });
  session.onAnnounce(envelope(ANSWER), evidence);
  assert.deepEqual(announced, [ANSWER]);
});

test('S1.1 账本拒收空 childId，即使宿主携带完整匹配的身份', (t) => {
  const { bus, targetId, attempt, reports, outbox } = ledgerFixture(t);
  const meta = { taskId: 't1', attemptId: 'a1', childId: 'c1', targetId };
  bus.ingestExternalAnnouncement(envelope(ANSWER, ''), undefined, undefined, targetId, meta);
  assert.equal(attempt().state, 'running');
  assert.equal(attempt().result, undefined);
  assert.deepEqual(reports, []);
  assert.deepEqual(outbox.listPending(), []);

  bus.ingestExternalAnnouncement(envelope(ANSWER), undefined, undefined, targetId, meta);
  assert.equal(attempt().state, 'completed');
  assert.equal(attempt().result?.summary, ANSWER);
  assert.deepEqual(outbox.listPending().map((entry) => entry.payload.speech), [ANSWER]);
});

const BARE_HEADER = 'taskId=t1\nattemptId=a1\n';
const BARE_BODY = '答案是五点半。';
const BARE_CASES = [
  { label: '裸头无 childId', raw: `${BARE_HEADER}body=${BARE_BODY}` },
  { label: '误标且 childId 为空', raw: `【任务结果】\n${BARE_HEADER}childId=\nbody=${BARE_BODY}` },
];

test('S1.2 裸头提取器识别行首、误标后和正文后独占一行的信封', () => {
  const strip = Reflect.get(taskEnvelope, 'stripBareTaskEnvelopeForSpeech') as unknown;
  assert.ok(typeof strip === 'function', 'task-envelope 必须导出裸头提取器');
  for (const raw of [
    ...BARE_CASES.map((row) => row.raw),
    `已有一段正文。\n\n${BARE_HEADER}childId=c1\nbody=${BARE_BODY}</body>`,
  ]) {
    assert.deepEqual(strip(raw), { matched: true, body: BARE_BODY });
  }
  assert.deepEqual(strip(BARE_BODY), { matched: false });
  const invalid = strip(`${BARE_HEADER}body=${BARE_BODY}\nchildId=other`);
  assert.deepEqual(invalid, { matched: false }, '正文中的保留身份行使信封无效');
});

for (const { label, raw } of BARE_CASES) {
  test(`S1.2 同步 reply 从${label}提取干净的正文`, async (t) => {
    await assertCleanReply(t, raw, BARE_BODY);
  });
}

test('S1.2 裸头缺少有效正文时同步 reply 拒绝输出', async (t) => {
  const { agent } = voiceFixture(t, `${BARE_HEADER}body=`);
  await assert.rejects(agent.reply('几点见面'), { name: 'Error', message: '任务结果信封不合法' });
});

for (const { label, raw } of BARE_CASES) {
  test(`S1.2 ${label}的身份行不能写入账本、汇报或 Outbox`, (t) => {
    const { bus, targetId, attempt, reports, outbox } = ledgerFixture(t);
    bus.ingestExternalAnnouncement(raw, undefined, undefined, targetId, {
      taskId: 't1', attemptId: 'a1', childId: 'c1', targetId,
    });

    const result = attempt().result;
    assert.doesNotMatch(result?.summary ?? '', ENVELOPE_METADATA, '账本 summary');
    assert.doesNotMatch(result?.speech ?? '', ENVELOPE_METADATA, '账本 speech');
    for (const report of reports) {
      assert.doesNotMatch(report.summary, ENVELOPE_METADATA, '汇报 summary');
      assert.doesNotMatch(report.verbatim ?? '', ENVELOPE_METADATA, '逐字汇报');
    }
    for (const announcement of outbox.listPending()) {
      assert.doesNotMatch(announcement.payload.speech, ENVELOPE_METADATA, 'Outbox speech');
    }
  });
}

const TRUNCATED = '博尔德克老版声优是仁内建之，新版是。';
const COMPLETE = '博尔德克：老版动画声优为仁内建之，新版动画声优为小原雅人。';

for (const header of ['', '[原意: 博尔德克的新旧版声优是谁？]\n']) {
  test(`S1.3 尾随信封补齐截断答复${header === '' ? '' : '并保留原意头'}`, async (t) => {
    await assertCleanReply(t, `${header}${TRUNCATED}\n\n${envelope(COMPLETE)}`, `${header}${COMPLETE}`);
  });
}

test('S1.3 完整前缀优先于尾随信封里的短注记', async (t) => {
  const prefix = '现在是晚上九点四十五分，十二月二号，星期三。';
  await assertCleanReply(t, `${prefix}\n\n${envelope('按宿主本地时间回答。')}`, prefix);
});

const REMOTE_ERROR = { status: 402, code: 'insufficient_balance', message: 'Insufficient Balance' };
const ERROR_REASON = { kind: 'error', error: REMOTE_ERROR };
const COMPLETED_REASON = { kind: 'completed' };

test('S1.4 session.status 分类保留宿主 reason 和 error', () => {
  const status = { sessionId: SESSION_ID, status: 'idle' };
  const notice = (params: Record<string, unknown>) => classifySessionFrame({ method: 'session.status', params });
  assert.deepEqual(notice({ ...status, reason: ERROR_REASON, error: REMOTE_ERROR }), {
    kind: 'status', ...status, reason: ERROR_REASON, error: REMOTE_ERROR,
  });
});

test('S1.4 无错误字段的 session.status 仍能分类', () => {
  const params = { sessionId: SESSION_ID, status: 'idle' };
  assert.deepEqual(classifySessionFrame({ method: 'session.status', params }), { kind: 'status', ...params });
});

for (const { error, next } of [
  { error: REMOTE_ERROR, next: 'armForeground' },
  { error: REMOTE_ERROR.message, next: 'noteTurnStart' },
] as const) {
  test(`S1.4 前台轮记录${typeof error === 'string' ? '字符串' : '对象'}错误，${next} 清除它`, () => {
    const router = new TurnRouter();
    const read = Reflect.get(router, 'readTurnError') as unknown;
    assert.ok(typeof read === 'function', 'TurnRouter 必须提供 readTurnError()');
    void router.armForeground(null, '第一问');
    router.noteTurnStart(1);
    router.noteTurnEnd(1, { reason: { kind: 'error', error } }, false);
    const recorded: unknown = read.call(router);
    assert.equal(typeof recorded === 'string' ? recorded : (recorded as { message?: unknown } | null)?.message,
      REMOTE_ERROR.message);
    if (typeof error !== 'string') {
      assert.equal(Reflect.get(recorded as object, 'status'), REMOTE_ERROR.status);
      assert.equal(Reflect.get(recorded as object, 'remoteCode'), REMOTE_ERROR.code);
    }

    if (next === 'armForeground') {
      router.finishForeground();
      void router.armForeground(null, '第二问');
    } else {
      router.noteTurnStart(2);
    }
    assert.ok(read.call(router) == null, '下一轮不能读取到上一轮的错误');
    router.finishForeground();
  });
}

interface SdkReply {
  readonly reason: unknown;
  readonly text?: string;
}

function mockSdk(t: TestContext, reply?: SdkReply): () => boolean {
  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SupersededStore.prototype, 'collect', () => {});
  t.mock.method(DshSession.prototype as unknown as { readSession(): string }, 'readSession', () => SESSION_ID);
  let promptSeen = false;
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const send = (frame: object) => stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
    const stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(line: string) {
        const { id, method, params } = JSON.parse(line) as {
          id: number; method: string; params: { sessionId?: string };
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
            promptSeen = true;
            const { sessionId } = params;
            const status = (status: string) => send({ method: 'session.status', params: { sessionId, status } });
            let seq = 0;
            const event = (type: string, data = {}) => send({
              method: 'session.event', params: { sessionId, event: { type, seq: ++seq, data: { turn: 1, ...data } } },
            });
            send({ id, result: {} });
            status('running');
            event('turn/start');
            if (reply === undefined) break;
            if (reply.text !== undefined) {
              event('assistant/message', { message: { content: [{ type: 'text', text: reply.text }] } });
            }
            event('turn/end', { reason: reply.reason });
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
      stdin, stdout, stderr: null,
      kill() { stdin.end(); return true; },
    }) satisfies DshChild;
  });
  return () => promptSeen;
}

for (const text of [undefined, '账户状态是…']) {
  test(`S1.4 SDK turn/end 错误在 idle 后透传${text === undefined ? '（无正文）' : '（已输出半句）'}`, async (t) => {
    mockSdk(t, { reason: ERROR_REASON, text });
    const session = new DshSession({ workDir: '.', mode: 'sdk', timeoutMs: 1_000 });
    t.after(() => session.stop());

    await assert.rejects(session.ask('查询账户'), (error: unknown) => {
      assert.ok(error instanceof DshError);
      assert.equal(error.kind, 'turn_error');
      assert.equal(error.code, 'DSH_TURN_ERROR');
      assert.equal(Reflect.get(error, 'status'), 402);
      assert.equal(Reflect.get(error, 'remoteCode'), 'insufficient_balance');
      assert.match(error.message, /Insufficient Balance/u);
      return true;
    });
  });
}

test('S1.4 正常结束的无正文 SDK 轮仍报 empty_answer', async (t) => {
  mockSdk(t, { reason: COMPLETED_REASON });
  const session = new DshSession({ workDir: '.', mode: 'sdk', timeoutMs: 1_000 });
  t.after(() => session.stop());
  await assert.rejects(session.ask('查询账户'), (error: unknown) => {
    assert.ok(error instanceof DshError);
    assert.equal(error.kind, 'empty_answer');
    assert.equal(error.code, 'DSH_EMPTY_ANSWER');
    return true;
  });
});

const OVERRIDES: VoiceRuntimeOverrides & { readonly dshTurnTimeoutMs: number } = { dshTurnTimeoutMs: 33_000 };
const CONFIG_INPUT = { sttSpec: 'qwen-realtime', turnJudgeEnabled: false, semanticEnabled: false };
const TIMEOUT_ENV = { DSH_TURN_TIMEOUT_MS: '45000' };

for (const { label, input, expected } of [
  { label: '运行时缺省', input: { env: {} }, expected: resolveDshTurnTimeoutMs({}) },
  { label: '环境变量覆盖缺省', input: { env: TIMEOUT_ENV }, expected: 45_000 },
  { label: 'overrides 优先于环境变量', input: { env: TIMEOUT_ENV, overrides: OVERRIDES }, expected: 33_000 },
]) {
  test(`S1.5 DSH_TURN_TIMEOUT_MS ${label}`, () => {
    const config = buildVoiceRuntimeConfig({ ...CONFIG_INPUT, ...input });
    assert.equal(Reflect.get(config, 'dshTurnTimeoutMs'), expected);
  });
}

function turnPhase(session: DshSession): string | undefined {
  const router = Reflect.get(session, 'router');
  if (router === null || typeof router !== 'object') return undefined;
  const view = Reflect.get(router, 'view');
  if (typeof view !== 'function') return undefined;
  const state = Reflect.apply(view, router, []) as { readonly turnPhase?: unknown };
  return typeof state.turnPhase === 'string' ? state.turnPhase : undefined;
}

async function assertTurnDeadline(
  t: TestContext,
  session: DshSession,
  timeoutMs: number,
  promptSeen: () => boolean,
): Promise<void> {
  t.after(() => session.stop());
  t.after(() => t.mock.timers.reset());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let deadlineReached: unknown;
  void session.ask('等待宿主结束').then(
    () => { deadlineReached = 'resolved'; },
    (error: unknown) => { deadlineReached = error; },
  );
  for (let i = 0; i < 100 && turnPhase(session) !== 'awaiting_idle'; i += 1) await setImmediate();
  assert.equal(promptSeen(), true, '假 SDK 必须收到本轮 prompt 后才推进单轮超时');
  assert.equal(turnPhase(session), 'awaiting_idle', '单轮计时必须已经启动');
  await setImmediate();
  t.mock.timers.tick(timeoutMs - 1);
  await setImmediate();
  assert.equal(deadlineReached as unknown, undefined, '超时前一毫秒仍在等待 idle');
  t.mock.timers.tick(1);
  await setImmediate();
  const outcome = deadlineReached as unknown;
  assert.ok(outcome instanceof DshError, `到 ${timeoutMs} ms 应抛出 DshError，实际 ${String(outcome)}`);
  assert.equal(outcome.kind, 'timeout');
}

test('S1.5 buildAgent 将 timeoutMs 用于 DshSession 的单轮等待', async (t) => {
  const promptSeen = mockSdk(t);
  const options = { workDir: '.', useSdk: true, provider: 'fake', model: 'fake', log: () => {}, timeoutMs: 250 };
  const { agent, dsh } = await buildAgent('dsh', options, new InMemoryAnnouncementOutbox());
  assert.ok(agent instanceof VoiceAgent);
  assert.ok(dsh instanceof DshSession);
  await assertTurnDeadline(t, dsh, options.timeoutMs, promptSeen);
});

test('S1.5 直接构造 DshSession 使用显式 timeoutMs 等待单轮结束', async (t) => {
  const promptSeen = mockSdk(t);
  const timeoutMs = 250;
  await assertTurnDeadline(t, new DshSession({ workDir: '.', mode: 'sdk', timeoutMs }), timeoutMs, promptSeen);
});
