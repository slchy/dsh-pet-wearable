import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import { cleanForSpeech, VoiceAgent } from '../src/agent.ts';
import { BackgroundTaskBus, type BackgroundTaskLifecycleEvent } from '../src/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import { CascadeAgent, CascadeLedgerBridge } from '../src/pipelines/cascade-agent.ts';
import { formatHostClockNote, LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { AgentProvider } from '../src/providers.ts';
import { FrontedAgent } from '../src/fronted-agent.ts';
import { isCancelRequest } from '../src/turn-router.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type {
  AskResult,
  HostCancelledEvent,
  HostSettledEvent,
  JsonRpcNotice,
  SessionSubagentFinishedFrame,
} from '../src/session/types.ts';
import { parseTaskResultEnvelope } from '../src/task-envelope.ts';
import { detectCommitDivergence } from '../src/voice/asr-commit-history.ts';

const MAIN_SESSION = 'main-session';
const PCM = Buffer.from([1, 2, 3, 4]);

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'slice-b-e2e-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function openLedger(t: TestContext) {
  const directory = await temporaryDirectory(t);
  const file = join(directory, 'tasks.jsonl');
  let current = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'slice-b-first' });
  t.after(() => current.close());
  return {
    get ledger() { return current; },
    file,
    reopen() {
      current.close();
      current = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'slice-b-reopened' });
      return current;
    },
  };
}

function envelope(taskId: string, attemptId: string, body: string): string {
  return `【TASK_RESULT】\ntaskId=${taskId}\nattemptId=${attemptId}\nchildId=child-1\nbody=${body}`;
}

function askResult(text: string): AskResult {
  return {
    text,
    sessionId: MAIN_SESSION,
    usage: null,
    durationMs: 1,
    resumed: true,
  };
}

function makeVoiceAgent(session: DshSession, text: string): VoiceAgent {
  session.ask = async () => askResult(text);
  return new VoiceAgent(session, () => {}, null);
}

function status(session: DshSession, value: string): void {
  (session as unknown as { handleLine(note: JsonRpcNotice): void }).handleLine({
    method: 'session.status',
    params: { sessionId: MAIN_SESSION, status: value },
  });
}

function event(session: DshSession, seq: number, type: string, data: Record<string, unknown>): void {
  (session as unknown as { handleLine(note: JsonRpcNotice): void }).handleLine({
    method: 'session.event',
    params: { sessionId: MAIN_SESSION, event: { seq, type, data } },
  });
}

function spontaneousRound(session: DshSession, seq: number, messages: readonly string[]): void {
  (session as unknown as { openSessionId: string | null }).openSessionId = MAIN_SESSION;
  status(session, 'running');
  event(session, seq, 'turn/start', { turn: seq });
  messages.forEach((text, index) => {
    event(session, seq + index + 1, 'assistant/message', {
      turn: seq,
      message: { content: [{ type: 'text', text }] },
    });
  });
  event(session, seq + messages.length + 1, 'turn/end', {
    turn: seq,
    reason: { kind: 'completed' },
  });
  status(session, 'idle');
}

test('S1 自发轮保留已有正文，前台异步移交仍覆盖正文', async (t) => {
  for (const ending of ['[ASYNC]', '[平静][ASYNC]', '【ASYNC】', '   ']) {
    const directory = await temporaryDirectory(t);
    const session = new DshSession({
      workDir: directory,
      sessionFile: join(directory, 'session.json'),
      log: () => {},
    });
    const voiceAgent = new VoiceAgent(session, () => {}, null);
    const spoken: string[] = [];
    const announced: string[] = [];
    voiceAgent.setAnnouncer((speech) => { spoken.push(speech); });
    const deliverAnnouncement = session.onAnnounce;
    session.onAnnounce = (text, evidence, evidences) => {
      announced.push(text);
      deliverAnnouncement?.(text, evidence, evidences);
    };
    t.after(() => { voiceAgent.dispose(); session.stop(); });

    const rawEnvelope = envelope('task-s1', 'attempt-s1', '后台检查已经完成。');
    spontaneousRound(session, 10, [rawEnvelope, ending]);

    assert.deepEqual(spoken, ['后台检查已经完成。'], `末段 ${JSON.stringify(ending)} 不得吞掉自发正文`);
    assert.deepEqual(announced, [rawEnvelope]);
  }

  const lateBodyDirectory = await temporaryDirectory(t);
  const lateBodySession = new DshSession({
    workDir: lateBodyDirectory,
    sessionFile: join(lateBodyDirectory, 'session.json'),
    log: () => {},
  });
  const lateBodyVoice = new VoiceAgent(lateBodySession, () => {}, null);
  const lateBody: string[] = [];
  lateBodyVoice.setAnnouncer((speech) => { lateBody.push(speech); });
  t.after(() => { lateBodyVoice.dispose(); lateBodySession.stop(); });
  spontaneousRound(lateBodySession, 30, ['[ASYNC]', '后来拿到了完整检查结果。']);
  assert.deepEqual(lateBody, ['后来拿到了完整检查结果。']);

  const emptyDirectory = await temporaryDirectory(t);
  const emptySession = new DshSession({
    workDir: emptyDirectory,
    sessionFile: join(emptyDirectory, 'session.json'),
    log: () => {},
  });
  const emptyVoice = new VoiceAgent(emptySession, () => {}, null);
  const emptyAnnouncements: string[] = [];
  emptyVoice.setAnnouncer((speech) => { emptyAnnouncements.push(speech); });
  t.after(() => { emptyVoice.dispose(); emptySession.stop(); });
  spontaneousRound(emptySession, 50, ['[ASYNC]']);
  assert.deepEqual(emptyAnnouncements, [], '只有移交标记的自发轮必须静默');

  const foreground = new TurnRouter();
  void foreground.armForeground({ no: asTurnNo(1), gen: asTurnGen(1) }, '帮我查一下');
  foreground.noteTurnStart(1, 1);
  assert.equal(foreground.acceptAssistantText({ turn: 1 }, '先发出的正文'), true);
  assert.equal(foreground.view().spontaneous.isActive, false);
  assert.equal(foreground.acceptAssistantText({ turn: 1 }, '[ASYNC]'), true);
  assert.equal(foreground.view().assistantText, '[ASYNC]');
});

test('S2 信封尾标签只从正文尾部剥离并保留严格头格式', () => {
  const prefix = '【TASK_RESULT】\ntaskId=t1\nattemptId=a1\nchildId=c1\nbody=';
  for (const suffix of ['</body>', '</BODY>', '  </body>  ', '</body></body>', '</BODY> </body>']) {
    assert.deepEqual(parseTaskResultEnvelope(`${prefix}完成结果 ${suffix}`), {
      taskId: 't1',
      attemptId: 'a1',
      childId: 'c1',
      body: '完成结果',
    }, `尾标签 ${JSON.stringify(suffix)} 应当从正文尾部剥离`);
  }
  assert.equal(parseTaskResultEnvelope(`${prefix}</body></BODY>`), null, '剥离后没有正文时必须拒绝');
  assert.equal(
    parseTaskResultEnvelope('【TASK_RESULT】\nattemptId=a1\ntaskId=t1\nchildId=c1\nbody=结果'),
    null,
    '身份字段顺序仍是固定协议',
  );
  assert.equal(
    parseTaskResultEnvelope(`${prefix}正文\ntaskId=伪造`),
    null,
    '正文里的保留身份行必须拒绝',
  );
});

test('S2 VoiceAgent 拆同步结果信封并把干净内容交给账本总线', async (t) => {
  const directory = await temporaryDirectory(t);
  const session = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'session.json'),
    log: () => {},
  });
  const body = '[原意: 帮我核对编译结果]\n[开心]构建和类型检查都通过了。';
  const voiceAgent = makeVoiceAgent(
    session,
    envelope('00000000-0000-0000-0000-123456789012', '00000000-0000-0000-0000-987654321098', `${body}</body>`),
  );
  t.after(() => { voiceAgent.dispose(); session.stop(); });

  const reply = await voiceAgent.reply('帮我核对编译结果');
  assert.equal(reply.text, body);
  assert.equal(reply.speech, '[原意: 帮我核对编译结果]\n构建和类型检查都通过了。');
  assert.equal(reply.emotion, 'happy');
  for (const privateText of ['TASK_RESULT', 'taskId=', 'attemptId=', 'childId=', '</body>']) {
    assert.equal(reply.text.includes(privateText), false, `${privateText} 不得进入 reply.text`);
    assert.equal(reply.speech.includes(privateText), false, `${privateText} 不得进入 reply.speech`);
  }
  assert.ok(reply.speech.includes('[原意: 帮我核对编译结果]'));

  const ledgerFixture = await openLedger(t);
  const reports: Array<{ summary: string; verbatim?: string; canonicalUser?: string }> = [];
  const bus = new BackgroundTaskBus({
    ledger: ledgerFixture.ledger,
    runner: {
      async execute(req) {
        const result = await voiceAgent.reply(req.query);
        return { ...result };
      },
    },
    onReport(report) {
      reports.push({ summary: report.summary, verbatim: report.verbatim, canonicalUser: report.canonicalUser });
    },
    log: () => {},
  });
  t.after(() => bus.dispose());
  bus.dispatch({ query: '编译结果', source: 'tool_call', turnNo: 1 });
  await setImmediate();
  await setImmediate();

  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, '构建和类型检查都通过了。');
  assert.equal(reports[0]?.verbatim, undefined, '账本不能因身份 UUID 元数据触发逐字朗读');
  assert.equal(reports[0]?.canonicalUser, '帮我核对编译结果');
  assert.equal(ledgerFixture.ledger.list()[0]?.attempts[0]?.result?.summary, '构建和类型检查都通过了。');
  assert.equal(ledgerFixture.ledger.list()[0]?.attempts[0]?.result?.speech, '构建和类型检查都通过了。');
});

test('S2 畸形同步信封 fail-closed，普通回复与异步移交维持原语义', async (t) => {
  const directory = await temporaryDirectory(t);
  for (const malformed of [
    '【TASK_RESULT】\ntaskId=t1\nattemptId=a1\nchildId=c1',
    '【TASK_RESULT】\ntaskId=t1\nattemptId=\nchildId=c1\nbody=结果',
    '【TASK_RESULT】\ntaskId=t1\nattemptId=a1\nchildId=c1\nbody=\n</body>',
    '【TASK_RESULT】\ntaskId=t1\nattemptId=a1\nchildId=c1\nbody=正文\nchildId=另一个',
  ]) {
    const session = new DshSession({ workDir: directory, sessionFile: join(directory, 'bad-session.json'), log: () => {} });
    const voiceAgent = makeVoiceAgent(session, malformed);
    t.after(() => { voiceAgent.dispose(); session.stop(); });
    await assert.rejects(voiceAgent.reply('执行后台任务'), (error: unknown) => (
      error instanceof Error && error.message === '任务结果信封不合法'
    ));
  }

  const normalSession = new DshSession({ workDir: directory, sessionFile: join(directory, 'normal-session.json'), log: () => {} });
  const normalAgent = makeVoiceAgent(normalSession, '[平静]普通同步答复。');
  t.after(() => { normalAgent.dispose(); normalSession.stop(); });
  const normal = await normalAgent.reply('说句话');
  assert.equal(normal.text, '[平静]普通同步答复。');
  assert.equal(normal.speech, '普通同步答复。');
  assert.equal(normal.asyncDispatched, undefined);

  const asyncSession = new DshSession({ workDir: directory, sessionFile: join(directory, 'async-session.json'), log: () => {} });
  const asyncAgent = makeVoiceAgent(asyncSession, '[平静][ASYNC]');
  t.after(() => { asyncAgent.dispose(); asyncSession.stop(); });
  const asyncReply = await asyncAgent.reply('继续异步处理');
  assert.equal(asyncReply.text, '');
  assert.equal(asyncReply.speech, '');
  assert.equal(asyncReply.asyncDispatched, true);
});

test('S2 尾随附带的任务信封与 DSML 闭合标签在同步和自发通道都被剥离', async (t) => {
  const directory = await temporaryDirectory(t);
  const trailingRaw = [
    '[原意: 我现在几点了？]',
    '现在是晚上九点四十五分，十二月二号，星期三。',
    '',
    '【TASK_RESULT】',
    'taskId=task-00000000-0000-0000-0000-123456789012',
    'attemptId=attempt-00000000-0000-0000-0000-987654321098',
    'childId=headless-time-answer',
    'body=按宿主本地时间回答。</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>',
  ].join('\n');

  const syncSession = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'trailing-sync.json'),
    log: () => {},
  });
  const syncAgent = makeVoiceAgent(syncSession, trailingRaw);
  t.after(() => { syncAgent.dispose(); syncSession.stop(); });
  const syncReply = await syncAgent.reply('我现在几点啦？');
  assert.equal(syncReply.speech, '[原意: 我现在几点了？]\n现在是晚上九点四十五分，十二月二号，星期三。');
  assert.equal(syncReply.text.includes('TASK_RESULT'), false);
  assert.equal(syncReply.text.includes('taskId='), false);

  const onlyCanonicalPrefix = `[原意: 查时间]\n${envelope('t-1', 'a-1', '晚上九点半。')}`;
  const prefixSession = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'prefix-only.json'),
    log: () => {},
  });
  const prefixAgent = makeVoiceAgent(prefixSession, onlyCanonicalPrefix);
  t.after(() => { prefixAgent.dispose(); prefixSession.stop(); });
  const prefixReply = await prefixAgent.reply('几点了');
  assert.equal(prefixReply.speech, '[原意: 查时间]\n晚上九点半。');
  assert.equal(prefixReply.text.includes('TASK_RESULT'), false);

  const announceSession = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'trailing-announce.json'),
    log: () => {},
  });
  const announceAgent = new VoiceAgent(announceSession, () => {}, null);
  const announced: string[] = [];
  announceAgent.setAnnouncer((speech) => { announced.push(speech); });
  t.after(() => { announceAgent.dispose(); announceSession.stop(); });
  spontaneousRound(announceSession, 80, [trailingRaw, '[ASYNC]']);
  assert.deepEqual(announced, ['[原意: 我现在几点了？]\n现在是晚上九点四十五分，十二月二号，星期三。']);

  assert.equal(
    cleanForSpeech('查证结论已确认。</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'),
    '查证结论已确认。',
  );
});

test('S3a 口语取消词识别覆盖不看了表达并保留否定语境守卫', () => {
  for (const said of ['算了，别查了，先不看了。', '先不看了', '别看了', '算了不看了吧']) {
    assert.equal(isCancelRequest(said), true, `${said} 应命中取消意图`);
  }
  for (const said of ['我昨天不看了那部电影', '别看了剧透', '算了算了他算得对', '为什么没有取消任务']) {
    assert.equal(isCancelRequest(said), false, `${said} 不应命中取消意图`);
  }
});

function cancellationWindow(): TurnRouter {
  const router = new TurnRouter();
  router.noteTurnStart(7, 4);
  return router;
}

test('S3b 宿主取消观察与终局观察互不混淆且尊重会话代次', () => {
  for (const [statusValue, stopReason] of [
    ['aborted', undefined],
    ['cancelled', undefined],
    [undefined, 'canceled'],
  ] as const) {
    const router = cancellationWindow();
    const frame: SessionSubagentFinishedFrame = {
      kind: 'subagent_finished',
      parentSessionId: MAIN_SESSION,
      childSessionId: `child-${statusValue ?? stopReason}`,
      ...(statusValue === undefined ? {} : { status: statusValue }),
      ...(stopReason === undefined ? {} : { stopReason }),
    };
    const cancelled = router.observeSubagentCancellation(frame, MAIN_SESSION, 4);
    assert.equal(cancelled?.targetId, frame.childSessionId);
    assert.equal(cancelled?.kind, 'continuable_subagent');
    assert.equal(typeof cancelled?.reason, 'string');
    assert.notEqual(cancelled?.reason.trim(), '');
    assert.equal(router.observeSubagentLifecycle(frame, MAIN_SESSION, 4), null, '取消不得改写既有终局观察契约');
  }

  const subagent = cancellationWindow();
  const aborted: SessionSubagentFinishedFrame = {
    kind: 'subagent_finished', parentSessionId: MAIN_SESSION, childSessionId: 'child-a', status: 'aborted',
  };
  assert.equal(subagent.observeSubagentCancellation({ ...aborted, parentSessionId: 'foreign' }, MAIN_SESSION, 4), null);
  assert.equal(subagent.observeSubagentCancellation(aborted, MAIN_SESSION, 3), null);
  for (const statusValue of ['completed', 'failed']) {
    assert.equal(subagent.observeSubagentCancellation({ ...aborted, status: statusValue }, MAIN_SESSION, 4), null);
  }

  const job = (data: Record<string, unknown>, generation = 4) => {
    const router = cancellationWindow();
    const event = { type: 'job/settled', data };
    const cancelled = router.observeHostCancellation(event, MAIN_SESSION, MAIN_SESSION, generation);
    return { router, event, cancelled };
  };
  for (const data of [
    { jobId: 'job-kill', owner: MAIN_SESSION, cause: 'kill' },
    { jobId: 'job-killed', owner: MAIN_SESSION, status: 'killed' },
  ]) {
    const observed = job(data);
    assert.deepEqual(observed.cancelled && {
      targetId: observed.cancelled.targetId,
      kind: observed.cancelled.kind,
    }, { targetId: data.jobId, kind: 'job' });
    assert.equal(typeof observed.cancelled?.reason, 'string');
    assert.notEqual(observed.cancelled?.reason.trim(), '');
    assert.equal(observed.router.observeHostFact(observed.event, MAIN_SESSION, MAIN_SESSION, 4), null);
  }
  for (const data of [
    { jobId: 'job-teardown', owner: MAIN_SESSION, cause: 'teardown' },
    { jobId: 'job-teardown-killed', owner: MAIN_SESSION, cause: 'teardown', status: 'killed' },
    { jobId: 'job-foreign', owner: 'foreign', cause: 'kill' },
    { jobId: 'job-complete', owner: MAIN_SESSION, status: 'completed' },
    { jobId: 'job-failed', owner: MAIN_SESSION, status: 'failed' },
  ]) {
    assert.equal(job(data).cancelled, null);
  }
  assert.equal(job({ jobId: 'job-old-generation', owner: MAIN_SESSION, cause: 'kill' }, 3).cancelled, null);

  const stoppedNotices = [
    { summary: 'the child was stopped before it finished', content: 'A stop notice arrived.' },
    { summary: 'A stop notice arrived.', content: 'the child was interrupted' },
    { summary: 'A stop notice arrived.', content: 'the child was aborted' },
  ];
  for (const notice of stoppedNotices) {
    const router = cancellationWindow();
    const stopped = {
      type: 'user/message',
      data: {
        id: 'notice-cancel',
        role: 'user',
        content: [{ type: 'text', text: notice.content }],
        source: { kind: 'subagent-settled', senderSessionId: 'child-stop', summary: notice.summary },
      },
    };
    const cancelled = router.observeHostCancellation(stopped, MAIN_SESSION, MAIN_SESSION, 4);
    assert.deepEqual(cancelled, {
      targetId: 'child-stop', kind: 'continuable_subagent', reason: 'host_subagent_stopped',
    });
    assert.equal(router.observeHostCancellation(stopped, 'foreign-session', MAIN_SESSION, 4), null);
    assert.equal(router.observeHostCancellation(stopped, MAIN_SESSION, MAIN_SESSION, 3), null);
    router.consumeStatus('running', MAIN_SESSION, MAIN_SESSION);
    router.observeAnnouncementSource({ type: 'turn/start', data: { turn: 7 } }, MAIN_SESSION, MAIN_SESSION, 4);
    router.observeAnnouncementSource(stopped, MAIN_SESSION, MAIN_SESSION, 4);
    router.observeAnnouncementSource({
      type: 'user/message',
      data: {
        id: 'notice-complete',
        role: 'user',
        content: [{ type: 'text', text: 'child finished successfully' }],
        source: { kind: 'subagent-settled', senderSessionId: 'child-done', summary: 'child finished successfully' },
      },
    }, MAIN_SESSION, MAIN_SESSION, 4);
    assert.equal(router.observeHostCancellation({
      type: 'user/message',
      data: {
        source: { kind: 'subagent-settled', senderSessionId: 'child-done', summary: 'child finished successfully' },
      },
    }, MAIN_SESSION, MAIN_SESSION, 4), null);
    router.acceptAssistantText({ turn: 7 }, '检查已完成。');
    router.noteTurnEnd(7, { reason: { kind: 'completed' } }, true);
    const announce = router.consumeStatus('idle', MAIN_SESSION, MAIN_SESSION).find((effect) => effect.type === 'announce');
    assert.ok(announce?.type === 'announce');
    assert.deepEqual(announce.evidences?.map((item) => item.targetId), ['child-done']);
  }
});

test('S3b DshSession 同步送出原生取消而 VoiceAgent 释放时解绑', async (t) => {
  const directory = await temporaryDirectory(t);
  const session = new DshSession({ workDir: directory, sessionFile: join(directory, 'session.json'), log: () => {} });
  const voiceAgent = new VoiceAgent(session, () => {}, null);
  const internal = session as unknown as { openSessionId: string | null; handleLine(note: JsonRpcNotice): void };
  internal.openSessionId = MAIN_SESSION;
  const cancelled: HostCancelledEvent[] = [];
  const settled: HostSettledEvent[] = [];
  voiceAgent.setNativeCancelledHandler((event) => { cancelled.push(event); });
  voiceAgent.setNativeSettledHandler((event) => { settled.push(event); });

  internal.handleLine({
    method: 'subagent.finished',
    params: { parentSessionId: MAIN_SESSION, childSessionId: 'child-native', status: 'aborted' },
  });
  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: { seq: 1, type: 'job/settled', data: { jobId: 'job-native', owner: MAIN_SESSION, cause: 'kill' } },
    },
  });
  assert.deepEqual(cancelled.map(({ targetId, kind }) => ({ targetId, kind })), [
    { targetId: 'child-native', kind: 'continuable_subagent' },
    { targetId: 'job-native', kind: 'job' },
  ]);
  assert.deepEqual(settled, []);

  voiceAgent.dispose();
  internal.handleLine({
    method: 'subagent.finished',
    params: { parentSessionId: MAIN_SESSION, childSessionId: 'child-after-dispose', status: 'cancelled' },
  });
  assert.equal(cancelled.length, 2);
  session.stop();
  t.after(() => session.stop());
});

test('S3b BackgroundTaskBus 取消唯一 handoff 并把终态持久化到 WAL', async (t) => {
  const fixture = await openLedger(t);
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger: fixture.ledger,
    runner: { async execute() { assert.fail('已移交任务不得重新执行'); } },
    onReport: () => {},
    onLifecycle: (item) => lifecycle.push(item),
    log: () => {},
  });
  t.after(() => bus.dispose());

  const refs: Array<{ taskId: string; attemptId: string; targetId: string; kind: 'job' | 'continuable_subagent' }> = [];
  for (const [targetId, kind] of [
    ['job-cancel', 'job'],
    ['child-cancel', 'continuable_subagent'],
  ] as const) {
    const handoff = bus.adoptDispatched(
      { query: `检查 ${targetId}`, source: 'tool_call', turnNo: refs.length + 1 },
      { asyncTargetId: targetId, asyncKind: kind },
    );
    assert.ok(handoff.attemptId);
    assert.equal(handoff.state(), 'running');
    const attemptId = handoff.attemptId;
    assert.ok(attemptId);
    refs.push({ taskId: handoff.taskId, attemptId, targetId, kind });
    assert.equal(bus.cancelNativeExecution({ targetId, kind, reason: 'native cancel' }), true);
    assert.equal(handoff.state(), 'cancelled');
    assert.equal(bus.cancelNativeExecution({ targetId, kind, reason: 'duplicate' }), false);
  }
  assert.equal(bus.cancelNativeExecution({ targetId: 'missing-target', kind: 'job', reason: 'missing' }), false);
  assert.equal(bus.cancelNativeExecution({ targetId: 'child-cancel', kind: 'job', reason: 'wrong kind' }), false);
  assert.equal(lifecycle.filter((item) => item.type === 'cancelled').length, 2);

  const lines = (await readFile(fixture.file, 'utf8')).trim().split(/\r?\n/u).map((line) => JSON.parse(line) as { type: string; taskId?: string; attemptId?: string });
  for (const ref of refs) {
    const events = lines.filter((line) => line.taskId === ref.taskId && line.attemptId === ref.attemptId);
    assert.deepEqual(events.map((line) => line.type).slice(-2), ['attempt.cancel_requested', 'attempt.cancelled']);
    const task = fixture.ledger.get(ref.taskId);
    assert.equal(task?.attempts.find((attempt) => attempt.attemptId === ref.attemptId)?.state, 'cancelled');
  }

  bus.dispose();
  const reopened = fixture.reopen();
  assert.deepEqual(reopened.markRecoveredUnknown(), [], '冷启动不得把已取消执行当成未决恢复项');
  for (const ref of refs) {
    assert.equal(reopened.get(ref.taskId)?.attempts.find((attempt) => attempt.attemptId === ref.attemptId)?.state, 'cancelled');
  }
});

function asyncReply(targetId: string) {
  return {
    text: '[ASYNC]', speech: '', asyncDispatched: true, asyncTargetId: targetId, asyncKind: 'job' as const,
  };
}

test('S3b LiveOrchestrator 注册宿主取消并在释放时解绑', async (t) => {
  const fixture = await openLedger(t);
  const handlers: Array<((event: HostCancelledEvent) => void) | null> = [];
  const inner: AgentProvider = {
    name: 'cancel-provider',
    sessionId: MAIN_SESSION,
    async reply() { return { text: '[ASYNC]', speech: '', asyncDispatched: true, asyncTargetId: 'unused-live', asyncKind: 'job' }; },
    setNativeCancelledHandler(handler) { handlers.push(handler); },
  };

  const live = new LiveOrchestrator({ inner, ledger: fixture.ledger, log: () => {} });
  const liveBus = (live as unknown as { bus: BackgroundTaskBus }).bus;
  const liveHandoff = liveBus.adoptDispatched(
    { query: 'live cancellation', source: 'tool_call', turnNo: 1 },
    { asyncTargetId: 'live-target', asyncKind: 'job' },
  );
  const liveHandler = handlers.at(-1);
  assert.equal(typeof liveHandler, 'function');
  liveHandler?.({ targetId: 'live-target', kind: 'job', reason: 'host killed' });
  assert.equal(liveHandoff.state(), 'cancelled');
  live.dispose();
  assert.equal(handlers.at(-1), null);
});

test('S3b CascadeLedgerBridge 注册宿主取消并在释放时解绑', async (t) => {
  const fixture = await openLedger(t);
  const handlers: Array<((event: HostCancelledEvent) => void) | null> = [];
  const cascadeInner: AgentProvider = {
    name: 'cascade-cancel-provider',
    sessionId: MAIN_SESSION,
    async reply() { return { text: '[ASYNC]', speech: '', asyncDispatched: true, asyncTargetId: 'unused-cascade', asyncKind: 'job' }; },
    setNativeCancelledHandler(handler) { handlers.push(handler); },
  };
  const bridge = new CascadeLedgerBridge({ ledger: fixture.ledger, inner: cascadeInner, log: () => {} });
  const cascadeTurn = bridge.beginTurn();
  bridge.settleAsync(cascadeTurn, Promise.resolve(asyncReply('cascade-target')), 'cascade cancellation');
  await setImmediate();
  const cascadeHandler = handlers.at(-1);
  assert.equal(typeof cascadeHandler, 'function');
  cascadeHandler?.({ targetId: 'cascade-target', kind: 'job', reason: 'host killed' });
  assert.equal(fixture.ledger.get(cascadeTurn.taskId)?.attempts[0]?.state, 'cancelled');
  bridge.dispose();
  assert.equal(handlers.at(-1), null);
});

test('S3b 前台与级联 Provider 原样透传原生取消处理器', () => {
  const registered: Array<((event: HostCancelledEvent) => void) | null> = [];
  const inner: AgentProvider = {
    name: 'cancel-forwarder',
    async reply() { return { text: 'ok', speech: 'ok' }; },
    setNativeCancelledHandler(handler) { registered.push(handler); },
  };
  const fronted = new FrontedAgent({ inner, apiKey: '', log: () => {} });
  const cascade = new CascadeAgent({ inner, apiKey: '', log: () => {} });
  const frontedProvider = fronted as unknown as AgentProvider;
  const cascadeProvider = cascade as unknown as AgentProvider;
  const first = (_event: HostCancelledEvent): void => {};
  const second = (_event: HostCancelledEvent): void => {};
  assert.equal(typeof frontedProvider.setNativeCancelledHandler, 'function');
  assert.equal(typeof cascadeProvider.setNativeCancelledHandler, 'function');
  frontedProvider.setNativeCancelledHandler?.(first);
  frontedProvider.setNativeCancelledHandler?.(null);
  cascadeProvider.setNativeCancelledHandler?.(second);
  cascadeProvider.setNativeCancelledHandler?.(null);
  assert.deepEqual(registered, [first, null, second, null]);
});

test('S4 语气词位置变化不构成预提交分歧', () => {
  assert.deepEqual(
    detectCommitDivergence('宫崎骏的老片子啊，真是百看', '宫崎骏的老片子真是百看不厌啊。'),
    { diverged: false, editRatio: 0 },
  );
  for (const [partial, final] of [
    ['今天天气真好啊', '今天天气真好呢'],
    ['好的啊，我先去', '嗯，好的我先去吃饭'],
  ] as const) {
    assert.deepEqual(detectCommitDivergence(partial, final), { diverged: false, editRatio: 0 });
  }
  for (const [partial, final] of [
    ['帮我查一下生态', '帮我查一下液体'],
    ['查一下班固密', '查一下本古迷'],
    ['我说的是黎曼猜想', '我说的是弥漫拆迁'],
  ] as const) {
    assert.equal(detectCommitDivergence(partial, final).diverged, true, `${partial} → ${final} 仍是真分歧`);
  }
  assert.equal(detectCommitDivergence('嗯嗯啊好', '你今天吃好了吗').diverged, true, '单字实义核心不能靠 includes 判成续写');
});

function localClockParts(nowMs: number): { date: string; time: string; weekday: string } {
  const dateParts = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(new Date(nowMs));
  const date = ['year', 'month', 'day']
    .map((type) => dateParts.find((part) => part.type === type)?.value ?? '')
    .join(' ');
  const time = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(new Date(nowMs));
  const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'long' }).format(new Date(nowMs));
  return { date, time, weekday };
}

function provider(calls: Array<{ text: string; note?: string }>): AgentProvider {
  return {
    name: 'clock-provider',
    async reply(text, _image, note) {
      calls.push({ text, ...(note === undefined ? {} : { note }) });
      return { text: '收到时间请求。', speech: '收到时间请求。' };
    },
  };
}

function fallbackLane(): null {
  return null;
}

function clockLane() {
  return {
    willServe: () => true,
    claim: () => null,
    discard: () => {},
    interrupt: () => {},
  };
}

function turn(text: string, utterancePcm?: Buffer) {
  return {
    no: asTurnNo(1),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
    ...(utterancePcm === undefined ? {} : { utterancePcm }),
  };
}

async function runTurn(host: LiveOrchestrator, text: string, utterancePcm?: Buffer): Promise<void> {
  for await (const _event of host.toEngine().respond(turn(text, utterancePcm), new AbortController().signal)) {
    // Drain the engine so foreground fallback and background dispatch both reach their execution points.
  }
}

test('S5 钟点注记按宿主本地年月日、星期、秒和 UTC 偏移格式化', () => {
  for (const invalid of [0, 1_000, 946_684_799_999, Number.NaN]) {
    assert.equal(formatHostClockNote(invalid), null);
  }
  const sample = Date.UTC(2026, 11, 2, 12, 34, 56);
  const offsetAtSample = new Date(sample).getTimezoneOffset();
  const localEvening = Date.UTC(2026, 11, 2, 18, 34, 56) + offsetAtSample * 60_000;
  for (const stamp of [sample, localEvening]) {
    const note = formatHostClockNote(stamp);
    assert.ok(note);
    const local = localClockParts(stamp);
    for (const part of local.date.split(' ')) assert.ok(note.includes(part));
    assert.ok(note.includes(local.weekday));
    assert.ok(note.includes(local.time));
    assert.equal(/(?:AM|PM|上午|下午)/iu.test(note), false, '钟点采用 24 小时制');
    const offsetMinutes = -new Date(stamp).getTimezoneOffset();
    const offsetSign = offsetMinutes < 0 ? '-' : '\\+';
    const offsetHour = Math.floor(Math.abs(offsetMinutes) / 60);
    const offsetMinute = String(Math.abs(offsetMinutes) % 60).padStart(2, '0');
    assert.match(note, new RegExp(`(?:UTC|GMT)\\s*${offsetSign}\\s*0?${offsetHour}(?::?${offsetMinute})?`, 'i'));
    assert.ok(note.includes('无需调用 shell'));
  }
});

test('S5 Live 后台任务在 runner.execute 的执行时刻注入时钟且不污染非钟点与虚拟时钟', async (t) => {
  let now = Date.UTC(2026, 11, 2, 12, 34, 40);
  const refinerStarted = deferred<void>();
  const finishRefinement = deferred<void>();
  const calls: Array<{ text: string; note?: string }> = [];
  const lane = clockLane();
  const host = new LiveOrchestrator({
    inner: provider(calls),
    now: () => now,
    refineAsr: async () => {
      refinerStarted.resolve();
      await finishRefinement.promise;
      return null;
    },
    log: () => {},
  });
  host.attachAudioLane(lane);
  t.after(() => host.dispose());

  await runTurn(host, '现在几点了？', PCM);
  await refinerStarted.promise;
  assert.equal(calls.length, 0, 'runner 尚在精转时不得提前取得钟点注记');
  now += 15_000;
  finishRefinement.resolve();
  await setImmediate();
  await setImmediate();

  assert.equal(calls.length, 1);
  const executionNote = formatHostClockNote(now);
  assert.ok(executionNote);
  assert.ok(calls[0]?.note?.includes(executionNote), '时钟注记应取精转完成后的执行时刻');
  assert.equal(calls[0]?.note?.includes(formatHostClockNote(now - 15_000) ?? 'dispatch-time'), false);

  const nonClockCalls: Array<{ text: string; note?: string }> = [];
  const nonClockHost = new LiveOrchestrator({ inner: provider(nonClockCalls), now: () => now, log: () => {} });
  nonClockHost.attachAudioLane(fallbackLane());
  t.after(() => nonClockHost.dispose());
  await runTurn(nonClockHost, '帮我查一下动画新番');
  assert.equal(nonClockCalls.length, 1);
  assert.equal((nonClockCalls[0]?.note ?? '').includes('无需调用 shell'), false);
  assert.equal(nonClockCalls[0]?.note, undefined);

  const virtualCalls: Array<{ text: string; note?: string }> = [];
  const virtualHost = new LiveOrchestrator({ inner: provider(virtualCalls), now: () => 1_000, log: () => {} });
  virtualHost.attachAudioLane(clockLane());
  t.after(() => virtualHost.dispose());
  await runTurn(virtualHost, '现在几点了？');
  await setImmediate();
  await setImmediate();
  assert.equal(virtualCalls.length, 1);
  assert.equal((virtualCalls[0]?.note ?? '').includes('无需调用 shell'), false);
  assert.equal((virtualCalls[0]?.note ?? '').includes('UTC'), false);

  const virtualFallbackCalls: Array<{ text: string; note?: string }> = [];
  const virtualFallbackHost = new LiveOrchestrator({
    inner: provider(virtualFallbackCalls), now: () => 1_000, log: () => {},
  });
  virtualFallbackHost.attachAudioLane(fallbackLane());
  t.after(() => virtualFallbackHost.dispose());
  await runTurn(virtualFallbackHost, '现在几点了？');
  assert.equal(virtualFallbackCalls.length, 1);
  assert.equal(virtualFallbackCalls[0]?.note, undefined);
});

test('S5 无音频车道的钟点兜底同样携带宿主本地时间', async (t) => {
  const now = Date.UTC(2026, 11, 2, 12, 34, 56);
  const calls: Array<{ text: string; note?: string }> = [];
  const host = new LiveOrchestrator({ inner: provider(calls), now: () => now, log: () => {} });
  t.after(() => host.dispose());
  await runTurn(host, '现在几点了？');
  assert.equal(calls.length, 1);
  const expected = formatHostClockNote(now);
  assert.ok(expected);
  assert.ok(calls[0]?.note?.includes(expected));
});
