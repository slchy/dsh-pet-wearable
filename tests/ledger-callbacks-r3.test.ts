import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import { AnnounceStore } from '../src/announce-store.ts';
import { PersistentTaskLedger, type TaskLedgerEvent } from '../src/background-task-ledger.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-agent.ts';
import type { DshSession } from '../src/session.ts';
import type { AgentAnnouncer, AgentProvider, AgentReplyView, AnnounceMeta } from '../src/providers.ts';

interface TaskKey {
  readonly taskId: string;
  readonly attemptId: string;
}

interface MockHost {
  readonly agent: AgentProvider;
  readonly emit: AgentAnnouncer;
}

function temporaryDirectory(t: TestContext, prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); });
  return directory;
}

function resultEnvelope(key: TaskKey, childId: string, body: string): string {
  return [
    '【TASK_RESULT】',
    `taskId=${key.taskId}`,
    `attemptId=${key.attemptId}`,
    `childId=${childId}`,
    `body=${body}`,
  ].join('\n');
}

function mockHost(): MockHost {
  let callback: AgentAnnouncer | null = null;
  const agent: AgentProvider = {
    name: 'fixture-dsh',
    sessionId: 'fixture-parent-session',
    async reply(): Promise<AgentReplyView> {
      return { text: '', speech: '' };
    },
    setAnnouncer(value) { callback = value; },
  };
  return {
    agent,
    emit(speech, emotion, meta) { callback?.(speech, emotion, meta); },
  };
}

function ledgerEvents(file: string): TaskLedgerEvent[] {
  return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/u)
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as TaskLedgerEvent);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flushCallbacks(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve); });
}

test('S24 VoiceAgent buffers ledger callbacks offline and flushes the first copy in FIFO order', (t) => {
  const directory = temporaryDirectory(t, 'ledger-callbacks-r3-voice-');
  const store = AnnounceStore.open({ file: join(directory, 'announcements.jsonl'), maxItems: 2 });
  assert.ok(store);
  const logs: string[] = [];
  const session: Pick<DshSession, 'onAnnounce'> = { onAnnounce: null };
  const voice = new VoiceAgent(session as DshSession, (line) => { logs.push(line); }, store);
  const onAnnounce = session.onAnnounce;
  assert.ok(onAnnounce);

  onAnnounce('【开心】旧版离线播报');
  for (let index = 0; index < 34; index += 1) {
    const key = { taskId: `voice-task-${index}`, attemptId: `voice-attempt-${index}` };
    onAnnounce(resultEnvelope(key, `voice-child-${index}`, `[开心]结果正文 ${index}`));
    if (index === 2) {
      onAnnounce(resultEnvelope(key, 'voice-child-2', '[担心]重复结果不能覆盖首份'));
    }
  }
  assert.equal(store.claim().length, 1, '仅 legacy 文本进入 AnnounceStore');
  assert.equal(store.claim()[0]?.text, '旧版离线播报');
  assert.equal(readFileSync(join(directory, 'announcements.jsonl'), 'utf8').includes('结果正文'), false);
  assert.ok(logs.some((line) => line.includes('voice-task-0') && line.includes('voice-attempt-0')));
  assert.equal(logs.some((line) => line.includes('结果正文') || line.includes('重复结果')), false);

  const calls: Array<Parameters<AgentAnnouncer>> = [];
  voice.setAnnouncer(null);
  voice.setAnnouncer((...args) => { calls.push(args); });

  assert.equal(calls.length, 32, '容量上限为 32，溢出后只保留最新 32 条');
  assert.deepEqual(calls.map(([, , meta]) => meta?.taskId),
    Array.from({ length: 32 }, (_, index) => `voice-task-${index + 2}`));
  assert.deepEqual(calls.map(([speech, emotion]) => [speech, emotion]),
    Array.from({ length: 32 }, (_, index) => [`结果正文 ${index + 2}`, 'happy']));
  assert.deepEqual(calls[0]?.[2], {
    taskId: 'voice-task-2',
    attemptId: 'voice-attempt-2',
    deliveryId: 'voice-task-2:voice-attempt-2',
    childId: 'voice-child-2',
  } satisfies AnnounceMeta);

  voice.setAnnouncer(null);
  const closingKey = { taskId: 'voice-closing-task', attemptId: 'voice-closing-attempt' };
  onAnnounce(resultEnvelope(closingKey, 'voice-closing-child', '关闭前暂存内容'));
  const dispose: unknown = Reflect.get(voice, 'dispose');
  assert.equal(typeof dispose, 'function', 'VoiceAgent 需要在关闭时清理暂存回调');
  if (typeof dispose === 'function') dispose.call(voice);
  voice.setAnnouncer((...args) => { calls.push(args); });
  assert.equal(calls.length, 32, 'dispose 丢弃剩余暂存，不能再向后续出口交出');
  assert.ok(logs.some((line) => line.includes(closingKey.taskId) && line.includes(closingKey.attemptId)));
  assert.equal(logs.some((line) => line.includes('关闭前暂存内容')), false);
});

test('S25 Cascade stages an early callback until handoff is durable, then settles and emits it once', async (t) => {
  const directory = temporaryDirectory(t, 'ledger-callbacks-r3-cascade-');
  const file = join(directory, 'tasks.jsonl');
  const ledger = PersistentTaskLedger.open({ file, processEpoch: 'r3-cascade' });
  t.after(() => { ledger.close(); });
  const host = mockHost();
  const logs: string[] = [];
  const store = AnnounceStore.open({ file: join(directory, 'announcements.jsonl') });
  assert.ok(store);
  const bridge = new CascadeLedgerBridge({ ledger, inner: host.agent, announceStore: store, log: (line) => logs.push(line) });
  t.after(() => { bridge.dispose(); });
  const outputLog: {
    values: Array<{
      readonly speech: string;
      readonly emotion: string | undefined;
      readonly meta: AnnounceMeta | undefined;
      readonly lastEvent: string | undefined;
    }>;
  } = { values: [] };
  bridge.setAnnouncer((speech, emotion, meta) => {
    outputLog.values.push({ speech, emotion, meta, lastEvent: ledgerEvents(file).at(-1)?.type });
  });

  const turn = bridge.beginTurn();
  const reply = deferred<AgentReplyView>();
  bridge.settleAsync(turn, reply.promise, '检查设备状态');
  const early = {
    taskId: turn.taskId,
    attemptId: turn.attemptId,
    deliveryId: `${turn.taskId}:${turn.attemptId}`,
    childId: 'fixture-child',
    targetId: 'fixture-child',
  };
  host.emit('首份早到结果', 'happy', early);
  host.emit('重复回调不能覆盖首份', 'worried', early);

  assert.equal(existsSync(file), false, 'handoff 尚未落账时不能创建 ledger');
  assert.equal(outputLog.values.length, 0, '暂存期间不能播报');
  assert.deepEqual(store.claim(), [], '暂存期间不能进入 AnnounceStore');

  reply.resolve({
    text: '[ASYNC]',
    speech: '[ASYNC]',
    asyncDispatched: true,
    asyncTargetId: 'fixture-child',
    asyncChildId: 'fixture-child',
    asyncKind: 'continuable_subagent',
    asyncParentSessionId: 'fixture-parent-session',
  });
  await flushCallbacks();

  const task = ledger.get(turn.taskId);
  assert.ok(task);
  const attempt = task.attempts.find((entry) => entry.attemptId === turn.attemptId);
  assert.ok(attempt);
  assert.equal(attempt.handoff, 'continuable_subagent');
  assert.equal(attempt.result?.summary, '首份早到结果');
  assert.equal(attempt.result?.emotion, 'happy');
  assert.equal(attempt.delivery?.deliveryId, `${turn.taskId}:${turn.attemptId}`);
  const firstOutput = (): typeof outputLog.values[number] | undefined => outputLog.values[0];
  const delivered = firstOutput();
  assert.ok(delivered);
  assert.deepEqual(delivered.meta, {
    taskId: turn.taskId,
    attemptId: turn.attemptId,
    deliveryId: `${turn.taskId}:${turn.attemptId}`,
  });
  assert.deepEqual(outputLog.values.map(({ speech, emotion, lastEvent }) => [speech, emotion, lastEvent]), [
    ['首份早到结果', 'happy', 'attempt.result'],
  ]);
  assert.deepEqual(ledgerEvents(file).map(({ type }) => type), [
    'task.created', 'attempt.started', 'attempt.handoff', 'attempt.result',
  ]);
  assert.equal(store.claim().length, 0);
  assert.equal(logs.some((line) => line.includes('首份早到结果') || line.includes('重复回调')), false);
});

test('S25 Cascade drops an early callback when the reply is synchronous or the bridge is disposed', async (t) => {
  const directory = temporaryDirectory(t, 'ledger-callbacks-r3-cascade-drop-');
  const file = join(directory, 'tasks.jsonl');
  const ledger = PersistentTaskLedger.open({ file, processEpoch: 'r3-cascade-drop' });
  t.after(() => { ledger.close(); });
  const host = mockHost();
  const logs: string[] = [];
  const bridge = new CascadeLedgerBridge({ ledger, inner: host.agent, log: (line) => logs.push(line) });
  const outputs: string[] = [];
  bridge.setAnnouncer((speech) => { outputs.push(speech); });

  const syncTurn = bridge.beginTurn();
  const syncReply = deferred<AgentReplyView>();
  bridge.settleAsync(syncTurn, syncReply.promise, '同步问题');
  host.emit('同步回复前的回调', 'happy', {
    taskId: syncTurn.taskId,
    attemptId: syncTurn.attemptId,
    deliveryId: `${syncTurn.taskId}:${syncTurn.attemptId}`,
    childId: 'fixture-child',
    targetId: 'fixture-child',
  });
  syncReply.resolve({ text: '直接答复', speech: '直接答复' });
  await flushCallbacks();

  const disposedTurn = bridge.beginTurn();
  const disposedReply = deferred<AgentReplyView>();
  bridge.settleAsync(disposedTurn, disposedReply.promise, '释放期间任务');
  host.emit('释放前暂存', 'happy', {
    taskId: disposedTurn.taskId,
    attemptId: disposedTurn.attemptId,
    deliveryId: `${disposedTurn.taskId}:${disposedTurn.attemptId}`,
    childId: 'fixture-child',
    targetId: 'fixture-child',
  });
  bridge.dispose();
  disposedReply.resolve({
    text: '[ASYNC]', speech: '[ASYNC]', asyncDispatched: true,
    asyncTargetId: 'fixture-child', asyncChildId: 'fixture-child', asyncKind: 'continuable_subagent',
  });
  await flushCallbacks();

  assert.deepEqual(outputs, []);
  assert.deepEqual(ledger.list(), []);
  assert.equal(existsSync(file), false);
  assert.ok(logs.some((line) => line.includes(syncTurn.taskId) && line.includes(syncTurn.attemptId)));
  assert.ok(logs.some((line) => line.includes(disposedTurn.taskId) && line.includes(disposedTurn.attemptId)));
  assert.equal(logs.some((line) => line.includes('同步回复前的回调') || line.includes('释放前暂存')), false);
});

test('S25 retry dispatch also stages the callback before persisting its new handoff', async (t) => {
  const directory = temporaryDirectory(t, 'ledger-callbacks-r3-retry-');
  const file = join(directory, 'tasks.jsonl');
  const ledger = PersistentTaskLedger.open({ file, processEpoch: 'r3-retry' });
  t.after(() => { ledger.close(); });
  const old = ledger.create({
    taskId: 'retry-task', attemptId: 'retry-old', query: '重新检查状态', source: 'early_rule', silent: false,
  });
  ledger.start(old.taskId, old.attemptId);
  ledger.bindHandoff(old.taskId, old.attemptId, {
    kind: 'job', asyncTargetId: 'fixture-job', delegated: true,
  });
  ledger.markUnknown(old.taskId, old.attemptId, 'fixture process exit');

  let callback: AgentAnnouncer | null = null;
  const inner: AgentProvider = {
    name: 'fixture-retry-dsh',
    sessionId: 'fixture-retry-parent',
    reply() {
      const active = ledger.get(old.taskId)?.activeAttemptId;
      assert.ok(active);
      callback?.('重试分支早到结果', 'happy', {
        taskId: old.taskId,
        attemptId: active,
        deliveryId: `${old.taskId}:${active}`,
        targetId: 'fixture-job',
      });
      return Promise.resolve({
        text: '[ASYNC]', speech: '[ASYNC]', asyncDispatched: true,
        asyncTargetId: 'fixture-job', asyncKind: 'job',
      });
    },
    setAnnouncer(value) { callback = value; },
  };
  const logs: string[] = [];
  const bridge = new CascadeLedgerBridge({ ledger, inner, log: (line) => logs.push(line) });
  t.after(() => { bridge.dispose(); });
  const outputLog: string[] = [];
  bridge.setAnnouncer((speech) => { outputLog.push(speech); });

  const outcome = await bridge.retry(old.taskId, 'fixture retry');
  assert.equal(outcome.outcome, 'dispatched', JSON.stringify({
    outcome,
    events: ledgerEvents(file).map(({ type, attemptId }) => [type, attemptId]),
    task: ledger.get(old.taskId),
  }));
  const task = ledger.get(old.taskId);
  assert.ok(task);
  const active = task.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId);
  assert.ok(active);
  assert.notEqual(active.attemptId, old.attemptId);
  assert.equal(active.handoff, 'job');
  assert.equal(active.result?.summary, '重试分支早到结果');
  assert.equal(active.delivery?.deliveryId, `${old.taskId}:${active.attemptId}`);
  assert.deepEqual(outputLog, ['重试分支早到结果']);
  assert.equal(logs.some((line) => line.includes('重试分支早到结果')), false);
});

test('S25 awaitingEntry keeps the newest 64 identities and audits the evicted identity', async (t) => {
  const directory = temporaryDirectory(t, 'ledger-callbacks-r3-capacity-');
  const file = join(directory, 'tasks.jsonl');
  const ledger = PersistentTaskLedger.open({ file, processEpoch: 'r3-capacity' });
  t.after(() => { ledger.close(); });
  const host = mockHost();
  const logs: string[] = [];
  const bridge = new CascadeLedgerBridge({ ledger, inner: host.agent, log: (line) => logs.push(line) });
  t.after(() => { bridge.dispose(); });
  const outputLog: string[] = [];
  bridge.setAnnouncer((speech) => { outputLog.push(speech); });

  const turns = Array.from({ length: 65 }, () => bridge.beginTurn());
  const replies = turns.map(() => deferred<AgentReplyView>());
  turns.forEach((turn, index) => { bridge.settleAsync(turn, replies[index]!.promise, `查询 ${index}`); });
  turns.forEach((turn, index) => {
    const targetId = `capacity-child-${index}`;
    host.emit('早到结果', 'happy', {
      taskId: turn.taskId,
      attemptId: turn.attemptId,
      deliveryId: `${turn.taskId}:${turn.attemptId}`,
      childId: targetId,
      targetId,
    });
  });
  replies.forEach((reply, index) => {
    const targetId = `capacity-child-${index}`;
    reply.resolve({
      text: '[ASYNC]', speech: '[ASYNC]', asyncDispatched: true,
      asyncTargetId: targetId, asyncKind: 'job',
    });
  });
  await flushCallbacks();

  assert.equal(ledger.list().length, 65);
  assert.equal(ledger.get(turns[0]!.taskId)?.attempts[0]?.result, undefined,
    '被容量淘汰的最早身份不能再结算');
  assert.equal(ledger.get(turns[64]!.taskId)?.attempts[0]?.result?.summary, '早到结果');
  assert.equal(outputLog.length, 64);
  assert.ok(logs.some((line) => line.includes(turns[0]!.taskId) && line.includes(turns[0]!.attemptId)));
});
