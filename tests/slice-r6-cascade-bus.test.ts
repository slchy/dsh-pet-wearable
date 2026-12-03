/** Cascade 对后台总线委派、早到事件因果隔离与重试收养的永久契约。 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import type { PersistedAnnouncement } from '../src/announcement-outbox.ts';
import {
  BackgroundTaskBus,
  formatTaskResultEnvelopeNote,
  type AdoptedAsyncHandoff,
  type AdoptedRetryHandoffInput,
  type BackgroundTaskRequest,
} from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
  type LedgerV2Event,
  type PersistedAttemptV2,
  type PersistedHandoffBinding,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import {
  silentTts,
  type AgentAnnouncer,
  type AgentProvider,
  type AgentReplyView,
  type AnnounceMeta,
} from '../src/providers.ts';
import {
  assemblePipelinePlan,
  assembleStreamingAgent,
  type AssembledStreamingPipeline,
} from '../src/runtime/pipeline-assembly.ts';
import type { HostCancelledEvent, HostSettledEvent } from '../src/session/types.ts';
import { UnboundHostEventInbox } from '../src/unbound-host-event-inbox.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const QUERY = '请核对这次测试报告的完整结果';
const CHILD = 'fixture-child';
const PARENT = 'fixture-parent';
const DSH_SESSION = 'fixture-dsh-session';
const JOB = 'fixture-job';
const ASYNC_JOB = {
  text: '[ASYNC]', speech: '', asyncDispatched: true, asyncKind: 'job', asyncTargetId: JOB,
} satisfies AgentReplyView;
interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

async function completesWithin(promise: Promise<unknown>, milliseconds = 150): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function valueWithin<T>(promise: Promise<T>, milliseconds = 500, label = 'operation'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${milliseconds} ms`)), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function taskEnvelope(ref: AttemptRef, childId: string, body: string): string {
  return [
    '【TASK_RESULT】',
    `taskId=${ref.taskId}`,
    `attemptId=${ref.attemptId}`,
    `childId=${childId}`,
    `body=${body}`,
  ].join('\n');
}

function noteIdentity(note: string | undefined): AttemptRef {
  const match = /(?:^|\r?\n)【TASK_RESULT】\r?\ntaskId=([^\r\n]+)\r?\nattemptId=([^\r\n]+)\r?\n/u.exec(note ?? '');
  const taskId = match?.[1]?.trim();
  const attemptId = match?.[2]?.trim();
  assert.ok(taskId && attemptId, 'dsh 注记必须携带预生成的任务与尝试身份');
  return { taskId, attemptId };
}

function attempt(ledger: BackgroundTaskLedgerV2, ref: AttemptRef): PersistedAttemptV2 {
  const entry = ledger.get(ref.taskId)?.attempts.find((item) => item.attemptId === ref.attemptId);
  assert.ok(entry, `缺少 attempt ${ref.taskId}:${ref.attemptId}`);
  return entry;
}

function ledgerEvents(file: string): LedgerV2Event[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerV2Event);
}

function makeHost(replyImpl: AgentProvider['reply'] = async () => ({ text: '同步答复', speech: '同步答复' })) {
  let announcer: AgentAnnouncer | null = null;
  let settledHandler: ((event: HostSettledEvent) => void) | null = null;
  let cancelledHandler: ((event: HostCancelledEvent) => void) | null = null;
  const replies: Array<Parameters<AgentProvider['reply']>> = [];
  const agent: AgentProvider = {
    name: 'r6-fixture-dsh',
    sessionId: DSH_SESSION,
    reply(...args) {
      replies.push(args);
      return replyImpl(...args);
    },
    setAnnouncer(callback) { announcer = callback; },
    setNativeSettledHandler(callback) { settledHandler = callback; },
    setNativeCancelledHandler(callback) { cancelledHandler = callback; },
  };
  return {
    agent,
    replies,
    announce(rawText: string, ref?: AttemptRef, targetId?: string, childId = CHILD, extra: AnnounceMeta = {}) {
      const callback = announcer;
      assert.ok(callback, '装配必须保留后台播报回调');
      callback(rawText, 'happy', {
        ...(ref === undefined ? {} : ref),
        ...(targetId === undefined ? {} : { targetId }),
        ...(ref === undefined ? {} : { childId }),
        ...extra,
      });
    },
    settled(event: HostSettledEvent) {
      const callback = settledHandler;
      assert.ok(callback, '装配必须保留原生 settled 回调');
      callback(event);
    },
    cancelled(event: HostCancelledEvent) {
      const callback = cancelledHandler;
      assert.ok(callback, '装配必须保留原生 cancelled 回调');
      callback(event);
    },
  };
}

type CascadeMode = 'cascade' | 'cascade-fast';

async function fixture(t: TestContext) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network call in Cascade fixture'); });
  const dir = mkdtempSync(join(tmpdir(), 'slice-r6-cascade-bus-'));
  const file = join(dir, 'background-tasks.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'r6-fixture-epoch' });
  const pipelines: AssembledStreamingPipeline[] = [];
  t.after(() => {
    for (const pipeline of pipelines.reverse()) pipeline.dispose();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function assemble(mode: CascadeMode, host: ReturnType<typeof makeHost>, log: string[] = []) {
    const env = mode === 'cascade-fast'
      ? { VOICE_PIPELINE: 'cascade', FAST_LANE_API_KEY: 'fixture-key' }
      : { VOICE_PIPELINE: 'cascade', FAST_LANE: '0' };
    const plan = assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
    const pipeline = assembleStreamingAgent({
      plan,
      env,
      dshAgent: host.agent,
      tts: silentTts(16_000),
      activity: { last: 0, inflight: 0 },
      memory: () => '',
      taskStatus: () => '',
      audit: () => {},
      log: (line) => log.push(line),
      speculate: false,
      refineAsr: null,
      ledger,
    });
    pipelines.push(pipeline);
    return pipeline;
  }
  return { ledger, file, assemble };
}

async function userTurn(
  pipeline: AssembledStreamingPipeline,
  mode: CascadeMode,
  query = QUERY,
  no = 1,
  note?: string,
): Promise<void> {
  if (mode === 'cascade') {
    await pipeline.agent.reply(query, undefined, note);
    return;
  }
  const engine = pipeline.engine;
  assert.ok(engine, 'cascade-fast 必须装配 CascadeAgent 引擎');
  for await (const _event of engine.respond({
    text: query,
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: true,
    image: { mime: 'image/png', bytes: Buffer.from([1]) },
    ...(note === undefined ? {} : { note }),
  }, new AbortController().signal)) {
    // 直达 dsh 的图像轮由测试消费完前台引擎事件。
  }
}

function busFor(ledger: BackgroundTaskLedgerV2, log: string[] = [], maxAsyncPending?: number) {
  return new BackgroundTaskBus({
    ledger,
    runner: { async execute() { return { text: 'runner', speech: 'runner' }; } },
    onReport: () => {},
    log: (line) => log.push(line),
    ...(maxAsyncPending === undefined ? {} : { maxAsyncPending }),
  });
}

function request(taskId: string): BackgroundTaskRequest & { readonly taskId?: string } {
  return { taskId, query: QUERY, source: 'tool_call', silent: false };
}

function adopted(ref: AttemptRef, targetId: string, kind: 'job' | 'continuable_subagent' = 'job'): AdoptedAsyncHandoff {
  return {
    ...ref,
    asyncKind: kind,
    asyncTargetId: targetId,
    ...(kind === 'continuable_subagent' ? {
      asyncChildId: targetId,
      asyncParentSessionId: PARENT,
      asyncDshSessionId: DSH_SESSION,
    } : {}),
  };
}

function seedRetry(ledger: BackgroundTaskLedgerV2, taskId: string, binding: PersistedHandoffBinding) {
  const original = { taskId, attemptId: `${taskId}-first` };
  ledger.create({ ...original, query: QUERY, source: 'tool_call', silent: false });
  ledger.start(original.taskId, original.attemptId);
  ledger.bindHandoff(original.taskId, original.attemptId, binding);
  ledger.markUnknown(original.taskId, original.attemptId, 'fixture retry seed');
  const next = ledger.retry(taskId, 'fixture explicit retry');
  ledger.start(next.taskId, next.attemptId);
  return { original, next, previousHandoff: attempt(ledger, next).binding };
}

function retryInput(ref: AttemptRef, previousHandoff: PersistedHandoffBinding): AdoptedRetryHandoffInput {
  return {
    ...ref,
    query: QUERY,
    source: 'tool_call',
    silent: false,
    previousHandoff,
  };
}

test('R6.1 cascade 与 cascade-fast 预生成信封、同步轮不写账且不等待后台队列', async (t) => {
  const f = await fixture(t);
  for (const mode of ['cascade', 'cascade-fast'] as const) {
    const firstReply = deferred<AgentReplyView>();
    const firstEntered = deferred<void>();
    let stagedReply: Deferred<AgentReplyView> | undefined;
    let stagedEntered: Deferred<void> | undefined;
    const host = makeHost(async (_text, _image, _note, _turn) => {
      if (host.replies.length === 1) {
        firstEntered.resolve();
        return firstReply.promise;
      }
      if (stagedReply !== undefined) {
        stagedEntered?.resolve();
        return stagedReply.promise;
      }
      return { text: '同步答复', speech: '同步答复', path: 'dsh' };
    });
    const log: string[] = [];
    const pipeline = f.assemble(mode, host, log);
    const heard: Array<{ speech: string; meta?: AnnounceMeta }> = [];
    pipeline.agent.setAnnouncer?.((speech, _emotion, meta) => heard.push({ speech, meta }));

    const firstTurn = userTurn(pipeline, mode, `${mode}-异步轮`, 1);
    assert.equal(await completesWithin(firstEntered.promise), true, '首轮必须抵达 dsh');
    const firstRef = noteIdentity(host.replies[0]?.[2]);
    const before = ledgerEvents(f.file).length;
    const secondTurn = userTurn(pipeline, mode, `${mode}-同步轮`, 2);
    const secondCompletedBeforeRelease = await completesWithin(secondTurn);
    firstReply.resolve(ASYNC_JOB);
    await valueWithin(Promise.all([firstTurn, secondTurn]));
    await nextTurn();

    assert.equal(secondCompletedBeforeRelease, true, '独立同步轮必须在前一轮未结算时返回');
    assert.equal(ledgerEvents(f.file).slice(before).filter((event) => event.taskId !== firstRef.taskId).length, 0,
      '同步回复不得写入任务账本');
    assert.equal(attempt(f.ledger, firstRef).state, 'running');
    assert.deepEqual(attempt(f.ledger, firstRef).binding && [
      attempt(f.ledger, firstRef).binding?.kind,
      attempt(f.ledger, firstRef).binding?.asyncTargetId,
      attempt(f.ledger, firstRef).binding?.delegated,
    ], ['job', JOB, true]);

    const pendingBeforeCallback = f.ledger.outbox.listPending().length;
    host.announce(taskEnvelope(firstRef, CHILD, '异步任务已完成'), firstRef, JOB, CHILD);
    await nextTurn();
    assert.equal(attempt(f.ledger, firstRef).state, 'completed');
    const pending = f.ledger.outbox.listPending();
    assert.equal(pending.length, pendingBeforeCallback + 1);
    assert.equal(pending.filter((entry) => entry.sourceRefs.some((source) =>
      source.taskId === firstRef.taskId && source.attemptId === firstRef.attemptId)).length, 1);
    assert.equal(heard.length, 1);
    assert.equal(heard[0]?.speech, '异步任务已完成');
    assert.deepEqual(Object.keys(heard[0]?.meta ?? {}).sort(),
      ['announceId', 'attemptId', 'sourceRefs', 'taskId']);
    assert.deepEqual(heard[0]?.meta?.sourceRefs, [firstRef]);

    stagedReply = deferred<AgentReplyView>();
    stagedEntered = deferred<void>();
    const childIndex = host.replies.length;
    const childTurn = userTurn(pipeline, mode, `${mode}-continuable-subagent`, childIndex + 1);
    assert.equal(await completesWithin(stagedEntered.promise), true, 'continuable_subagent 轮必须抵达 dsh');
    const childRef = noteIdentity(host.replies[childIndex]?.[2]);
    stagedReply.resolve({
      text: '[ASYNC]', speech: '', asyncDispatched: true,
      asyncKind: 'continuable_subagent', asyncTargetId: CHILD, asyncChildId: CHILD,
      asyncParentSessionId: PARENT,
    });
    await valueWithin(childTurn);
    stagedReply = undefined;
    stagedEntered = undefined;
    assert.deepEqual([
      attempt(f.ledger, childRef).state,
      attempt(f.ledger, childRef).binding?.kind,
      attempt(f.ledger, childRef).binding?.asyncTargetId,
      attempt(f.ledger, childRef).binding?.childId,
    ], ['running', 'continuable_subagent', CHILD, CHILD]);
    host.announce(taskEnvelope(childRef, CHILD, '子代理任务已完成'), childRef, CHILD, CHILD);
    await nextTurn();
    assert.equal(attempt(f.ledger, childRef).state, 'completed');
    assert.deepEqual(heard.map((entry) => entry.speech), ['异步任务已完成', '子代理任务已完成']);

    const badEvidence: readonly [string, AgentReplyView][] = [
      ['missing target', { text: '[ASYNC]', speech: '', asyncDispatched: true, asyncKind: 'job' }],
      ['invalid kind', {
        text: '[ASYNC]', speech: '', asyncDispatched: true, asyncTargetId: 'bad-kind',
        asyncKind: 'invalid' as AgentReplyView['asyncKind'],
      }],
      ['missing child', {
        text: '[ASYNC]', speech: '', asyncDispatched: true, asyncTargetId: 'bad-child',
        asyncKind: 'continuable_subagent',
      }],
    ];
    for (const [label, reply] of badEvidence) {
      const index = host.replies.length;
      const eventCount = ledgerEvents(f.file).length;
      const bytesBeforeReply = readFileSync(f.file, 'utf8');
      stagedReply = deferred<AgentReplyView>();
      stagedEntered = deferred<void>();
      const turn = userTurn(pipeline, mode, `${mode}-${label}`, index + 1);
      assert.equal(await completesWithin(stagedEntered.promise), true, `${label} 必须抵达 dsh`);
      const ref = noteIdentity(host.replies[index]?.[2]);
      host.announce(taskEnvelope(ref, CHILD, '无效早到回调'), ref, reply.asyncTargetId ?? 'bad-target', CHILD);
      assert.equal(readFileSync(f.file, 'utf8'), bytesBeforeReply,
        `${label} 的早到回调必须在 reply resolve 前暂存`);
      stagedReply.resolve(reply);
      await valueWithin(turn);
      stagedReply = undefined;
      stagedEntered = undefined;
      assert.equal(f.ledger.get(ref.taskId), undefined, `${label} 不得落任务账本`);
      assert.equal(ledgerEvents(f.file).length, eventCount, `${label} 不得写账`);
      await nextTurn();
      assert.equal(f.ledger.get(ref.taskId), undefined, `${label} 的暂存事件不得泄漏到账本`);
      assert.ok(log.some((line) => line.includes(ref.taskId) && line.includes('丢弃')),
        `${label} 时早到回调必须从收件箱清理`);
    }
  }
});

test('R6.2 早到 settled 与 Phase B 公告按因果顺序暂存并重放', async (t) => {
  const f = await fixture(t);
  for (const phaseB of ['envelope', 'plain'] as const) {
    const pendingReply = deferred<AgentReplyView>();
    const entered = deferred<void>();
    const host = makeHost(async () => {
      entered.resolve();
      return pendingReply.promise;
    });
    const pipeline = f.assemble('cascade', host);
    const heard: string[] = [];
    pipeline.agent.setAnnouncer?.((speech) => heard.push(speech));
    const turn = userTurn(pipeline, 'cascade', `早到-${phaseB}`);
    assert.equal(await completesWithin(entered.promise), true, '早到用例必须抵达 dsh');
    const ref = noteIdentity(host.replies[0]?.[2]);
    const startBytes = existsSync(f.file) ? readFileSync(f.file, 'utf8') : '';

    host.settled({ targetId: JOB, kind: 'job', status: 'completed', detail: '宿主终态' });
    host.announce(
      phaseB === 'envelope' ? taskEnvelope(ref, CHILD, 'Phase B 正文') : 'Phase B 正文',
      phaseB === 'envelope' ? ref : undefined,
      JOB,
      CHILD,
      phaseB === 'plain' ? { childId: CHILD } : {},
    );
    assert.equal(existsSync(f.file) ? readFileSync(f.file, 'utf8') : '', startBytes,
      'reply 尚未返回时不得写入异步任务账本');
    assert.deepEqual(heard, [], 'reply 尚未返回时不得播报');

    pendingReply.resolve(ASYNC_JOB);
    await valueWithin(turn);
    await nextTurn();
    assert.equal(attempt(f.ledger, ref).state, 'completed');
    assert.equal(f.ledger.outbox.listPending().filter((entry) => entry.sourceRefs.some((source) =>
      source.taskId === ref.taskId && source.attemptId === ref.attemptId)).length, 1);
    assert.deepEqual(heard, ['Phase B 正文']);
    const resultIndex = ledgerEvents(f.file).findIndex((event) =>
      event.type === 'attempt.result' && event.taskId === ref.taskId && event.attemptId === ref.attemptId);
    const enqueueIndex = ledgerEvents(f.file).findIndex((event) =>
      event.type === 'announce.enqueued' && event.taskId === ref.taskId && event.attemptId === ref.attemptId);
    assert.ok(resultIndex >= 0 && enqueueIndex > resultIndex, '原生 settled 必须先于 Phase B 公告结算');
  }
});

test('R6.2 收件箱按序号剪除纯目标条目并保留完整信封公告', () => {
  const dropped: string[] = [];
  const inbox = new UnboundHostEventInbox({
    onDrop: (event, reason) => dropped.push(`${event.type}:${reason}`),
  });
  inbox.stage({ type: 'settled', event: { targetId: 'settled-old', kind: 'job', status: 'completed' } });
  inbox.stage({ type: 'cancelled', event: { targetId: 'cancel-old', kind: 'job', reason: 'stopped' } });
  inbox.stage({ type: 'announcement', targetId: 'plain-old', rawText: '旧公告' });
  const ref = { taskId: 'enveloped', attemptId: 'attempt-1' };
  inbox.stage({ type: 'announcement', ...ref, targetId: 'enveloped-target', rawText: '信封公告' });
  inbox.stage({ type: 'settled', event: { targetId: 'settled-new', kind: 'job', status: 'completed' } });

  assert.equal(inbox.pruneTargetAtOrBefore(3, 'stale_turn'), 3);
  assert.equal(inbox.size, 2);
  assert.deepEqual(dropped, [
    'settled:stale_turn', 'cancelled:stale_turn', 'announcement:stale_turn',
  ]);
  assert.deepEqual(inbox.drainFor({ ...ref, targetId: 'enveloped-target' }), [
    { type: 'announcement', ...ref, targetId: 'enveloped-target', rawText: '信封公告' },
  ]);
  assert.deepEqual(inbox.drainFor({ kind: 'job', targetId: 'settled-new' }), [
    { type: 'settled', event: { targetId: 'settled-new', kind: 'job', status: 'completed' } },
  ]);
  assert.equal(inbox.size, 0);
});

test('R6.2 重叠轮次复用目标时旧序号不阻止真实早到结算', async (t) => {
  const f = await fixture(t);
  const replyA = deferred<AgentReplyView>();
  const replyB = deferred<AgentReplyView>();
  const enteredA = deferred<void>();
  const enteredB = deferred<void>();
  const host = makeHost(async (_text, _image, _note, _turn) => {
    if (host.replies.length === 1) {
      enteredA.resolve();
      return replyA.promise;
    }
    enteredB.resolve();
    return replyB.promise;
  });
  const pipeline = f.assemble('cascade', host);
  const turnA = userTurn(pipeline, 'cascade', 'Turn A');
  assert.equal(await completesWithin(enteredA.promise), true, 'Turn A 必须抵达 dsh');
  host.settled({ targetId: 'reused', kind: 'job', status: 'completed' });
  const turnB = userTurn(pipeline, 'cascade', 'Turn B', 2);
  assert.equal(await completesWithin(enteredB.promise), true, 'Turn B 必须在 Turn A 未结算时抵达 dsh');
  const refB = noteIdentity(host.replies[1]?.[2]);

  replyA.resolve({ text: 'Turn A 同步答复', speech: 'Turn A 同步答复' });
  await valueWithin(turnA);
  host.settled({ targetId: 'reused', kind: 'job', status: 'completed' });
  replyB.resolve({ ...ASYNC_JOB, asyncTargetId: 'reused' });
  await valueWithin(turnB);
  await nextTurn();

  assert.equal(attempt(f.ledger, refB).state, 'completed');
  assert.equal(attempt(f.ledger, refB).binding?.asyncTargetId, 'reused');
});

test('R6.2 外部移交最多保留 64 个令牌且淘汰令牌不能窃取旧目标事件', async (t) => {
  const f = await fixture(t);
  const log: string[] = [];
  const bus = busFor(f.ledger, log);
  t.after(() => bus.dispose());
  const evictedRef = { taskId: 'evicted-task', attemptId: 'evicted-attempt' };
  const evictedToken = bus.beginExternalHandoff(evictedRef);
  bus.settleNativeExecution({ targetId: 'old-target', kind: 'job', status: 'completed' });
  for (let index = 1; index <= 64; index += 1) {
    bus.beginExternalHandoff({ taskId: `task-${index}`, attemptId: `attempt-${index}` });
  }
  assert.ok(log.some((line) => line.includes('evicted-task:evicted-attempt')),
    '第 65 个活动令牌必须审计淘汰最早的预分配身份');
  assert.ok(log.some((line) => line.includes('old-target') && line.includes('丢弃')),
    '淘汰令牌时必须丢弃其暂存目标事件');

  const handle = bus.adoptDispatched(request('evicted-token-adoption'), {
    ...evictedRef,
    asyncKind: 'job',
    asyncTargetId: 'old-target',
    handoffToken: evictedToken,
  });
  assert.equal(handle.taskId, evictedRef.taskId);
  assert.equal(handle.attemptId, evictedRef.attemptId);
  assert.equal(f.ledger.get(handle.taskId)?.attempts[0]?.state, 'running');
  assert.deepEqual(f.ledger.outbox.listPending(), []);
});

test('R6.3 Cascade 显式重试直调 dsh、信封使用新身份且 dispose 立即收 unknown', async (t) => {
  const f = await fixture(t);
  for (const mode of ['cascade', 'cascade-fast'] as const) {
    const retryReply = deferred<AgentReplyView>();
    const retryEntered = deferred<void>();
    let normalReplyCount = 0;
    const host = makeHost(async (_text, _image, _note, _turn) => {
      const index = host.replies.length;
      if (index === 1) return ASYNC_JOB;
      if (index === 2) {
        retryEntered.resolve();
        return retryReply.promise;
      }
      normalReplyCount += 1;
      return { text: '并行同步答复', speech: '并行同步答复' };
    });
    const pipeline = f.assemble(mode, host);
    const firstTurn = userTurn(pipeline, mode, `初次移交-${mode}`);
    await valueWithin(firstTurn, 500, `${mode} first turn`);
    const original = noteIdentity(host.replies[0]?.[2]);
    host.announce(taskEnvelope(original, CHILD, '首次异步失败'), original, JOB, CHILD, { status: 'failed' });
    await nextTurn();
    assert.equal(attempt(f.ledger, original).state, 'failed');

    const retryMethod = pipeline.agent.retryBackgroundTask;
    assert.ok(retryMethod, 'Cascade 必须暴露显式重试能力');
    const retryPromise = retryMethod.call(pipeline.agent, original.taskId);
    assert.equal(await completesWithin(retryEntered.promise), true, '显式重试必须直达 dsh');
    const fresh = noteIdentity(host.replies[1]?.[2]);
    assert.equal(fresh.taskId, original.taskId);
    assert.notEqual(fresh.attemptId, original.attemptId);
    assert.equal(host.replies[1]?.[0], host.replies[0]?.[0]);
    assert.equal(normalReplyCount, 0);

    const secondTurn = userTurn(pipeline, mode, `重试挂起时同步轮-${mode}`, 2);
    const secondCompletedBeforeRelease = await completesWithin(secondTurn);
    retryReply.resolve(ASYNC_JOB);
    assert.equal(secondCompletedBeforeRelease, true, 'retry 不能经过后台 Bus 串行队列');
    await valueWithin(retryPromise, 500, `${mode} retry`);
    await valueWithin(secondTurn, 500, `${mode} second turn`);
    assert.equal(attempt(f.ledger, fresh).state, 'running');
  }

  const hanging = deferred<AgentReplyView>();
  const entered = deferred<void>();
  const host = makeHost(async (_text, _image, _note, _turn) => {
    if (host.replies.length === 1) return ASYNC_JOB;
    entered.resolve();
    return hanging.promise;
  });
  const pipeline = f.assemble('cascade', host);
  let heardAfterDispose = 0;
  pipeline.agent.setAnnouncer?.(() => { heardAfterDispose += 1; });
  await valueWithin(userTurn(pipeline, 'cascade', 'dispose 前的初次移交'), 500, 'dispose seed turn');
  const original = noteIdentity(host.replies[0]?.[2]);
  host.announce(taskEnvelope(original, CHILD, '先失败再重试'), original, JOB, CHILD, { status: 'failed' });
  await nextTurn();
  heardAfterDispose = 0;
  const retryMethod = pipeline.agent.retryBackgroundTask;
  assert.ok(retryMethod);
  const retryPromise = retryMethod.call(pipeline.agent, original.taskId);
  assert.equal(await completesWithin(entered.promise), true, '待释放重试必须已进入 dsh');
  const fresh = noteIdentity(host.replies[1]?.[2]);
  pipeline.dispose();
  const bytesAtDispose = readFileSync(f.file, 'utf8');
  assert.equal(attempt(f.ledger, fresh).state, 'unknown');
  hanging.resolve({ text: '迟到同步答复', speech: '迟到同步答复' });
  assert.equal(await completesWithin(retryPromise), true, '迟到回复不得让已 dispose 的 retry 悬挂');
  await nextTurn();
  assert.equal(readFileSync(f.file, 'utf8'), bytesAtDispose, 'dispose 后迟到回复不得写账');
  assert.equal(heardAfterDispose, 0, 'dispose 后迟到回复不得播报');
  assert.equal(f.ledger.outbox.listPending().some((entry) => entry.sourceRefs.some((ref) =>
    ref.taskId === fresh.taskId && ref.attemptId === fresh.attemptId)), false);
});

test('R6.3 重试异步描述符冲突返回 unknown 并保持账本未知态', async (t) => {
  const f = await fixture(t);
  const host = makeHost(async () => host.replies.length === 1
    ? ASYNC_JOB
    : { ...ASYNC_JOB, asyncTargetId: 'different-job' });
  const pipeline = f.assemble('cascade', host);
  await valueWithin(userTurn(pipeline, 'cascade', '重试描述符冲突的初次移交'));
  const original = noteIdentity(host.replies[0]?.[2]);
  host.announce(taskEnvelope(original, CHILD, '初始失败'), original, JOB, CHILD, { status: 'failed' });
  await nextTurn();

  const retryMethod = pipeline.agent.retryBackgroundTask;
  assert.ok(retryMethod);
  const result = await valueWithin(retryMethod.call(pipeline.agent, original.taskId));
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.taskId, original.taskId);
  if (result.outcome === 'unknown') {
    assert.equal(attempt(f.ledger, result).state, 'unknown');
  }
});

test('R6.3 retry handoff 冲突拒绝改绑，兼容证据合并并重放三类早到回调', async (t) => {
  const f = await fixture(t);
  const conflictLogs: string[] = [];
  const bus = busFor(f.ledger, conflictLogs);
  t.after(() => bus.dispose());
  const originalBinding: PersistedHandoffBinding = {
    kind: 'continuable_subagent',
    asyncTargetId: CHILD,
    delegated: true,
    childId: CHILD,
    childLabel: '旧 child 标签',
    childCreatedAt: 1234,
    parentSessionId: PARENT,
    dshSessionId: DSH_SESSION,
  };
  const conflicting: readonly [string, (base: AdoptedAsyncHandoff) => AdoptedAsyncHandoff][] = [
    ['kind', (base) => ({ ...base, asyncKind: 'job' })],
    ['asyncTargetId', (base) => ({ ...base, asyncTargetId: 'other-target' })],
    ['childId', (base) => ({ ...base, asyncChildId: 'other-child' })],
    ['parentSessionId', (base) => ({ ...base, asyncParentSessionId: 'other-parent' })],
    ['dshSessionId', (base) => ({ ...base, asyncDshSessionId: 'other-session' })],
  ];
  for (const [field, conflict] of conflicting) {
    const seeded = seedRetry(f.ledger, `conflict-${field}`, originalBinding);
    const before = readFileSync(f.file, 'utf8');
    const token = bus.beginExternalHandoff(seeded.next);
    bus.ingestExternalAnnouncement(
      taskEnvelope(seeded.next, CHILD, `冲突 ${field}`),
      undefined,
      QUERY,
      CHILD,
      { ...seeded.next, childId: CHILD },
    );
    const result = bus.adoptRetryHandoff(
      retryInput(seeded.next, seeded.previousHandoff!),
      { ...conflict(adopted(seeded.next, CHILD, 'continuable_subagent')), handoffToken: token },
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.reason.trim());
    assert.equal(readFileSync(f.file, 'utf8'), before, `${field} 冲突不得写 bindHandoff 或结果`);
    assert.equal(attempt(f.ledger, seeded.next).binding?.delegated, false);
    assert.ok(conflictLogs.some((line) => line.includes(seeded.next.taskId) && line.includes('丢弃')),
      `${field} 冲突必须清理早到回调暂存`);
  }

  const mergeSeed = seedRetry(f.ledger, 'merge-preserves-descriptor', originalBinding);
  const mergeToken = bus.beginExternalHandoff(mergeSeed.next);
  const body = taskEnvelope(mergeSeed.next, CHILD, '重放的最终结果');
  bus.ingestExternalAnnouncement(body, undefined, QUERY, CHILD, {
    ...mergeSeed.next, childId: CHILD, targetId: CHILD,
  });
  assert.equal(attempt(f.ledger, mergeSeed.next).result, undefined);
  const merged = bus.adoptRetryHandoff(
    retryInput(mergeSeed.next, mergeSeed.previousHandoff!),
    {
      ...adopted(mergeSeed.next, CHILD, 'continuable_subagent'),
      asyncParentSessionId: undefined,
      asyncDshSessionId: undefined,
      handoffToken: mergeToken,
    },
  );
  assert.deepEqual(merged, { ok: true });
  assert.deepEqual(attempt(f.ledger, mergeSeed.next).binding, {
    ...originalBinding,
    delegated: true,
  });
  assert.equal(attempt(f.ledger, mergeSeed.next).result?.summary, '重放的最终结果');

  for (const kind of ['settled', 'cancelled'] as const) {
    const targetId = `replay-${kind}-target`;
    const binding = { kind: 'job', asyncTargetId: targetId, delegated: true } satisfies PersistedHandoffBinding;
    const original = { taskId: `replay-${kind}`, attemptId: `replay-${kind}-first` };
    f.ledger.create({ ...original, query: QUERY, source: 'tool_call', silent: false });
    f.ledger.start(original.taskId, original.attemptId);
    f.ledger.bindHandoff(original.taskId, original.attemptId, binding);
    f.ledger.recordResult(original.taskId, original.attemptId, {
      attemptId: original.attemptId,
      status: 'failed',
      summary: 'prior attempt failed before retry',
    }, { enqueue: false });
    const next = f.ledger.retry(original.taskId, 'fixture explicit retry');
    f.ledger.start(next.taskId, next.attemptId);
    const previousHandoff = attempt(f.ledger, next).binding;
    assert.ok(previousHandoff);
    const token = bus.beginExternalHandoff(next);
    if (kind === 'settled') bus.settleNativeExecution({ targetId, kind: 'job', status: 'completed' });
    else bus.cancelNativeExecution({ targetId, kind: 'job', reason: 'cancelled early' });
    const outcome = bus.adoptRetryHandoff(retryInput(next, previousHandoff), {
      ...adopted(next, targetId), handoffToken: token,
    });
    assert.deepEqual(outcome, { ok: true });
    if (kind === 'settled') assert.equal(attempt(f.ledger, next).state, 'completed');
    else assert.equal(attempt(f.ledger, next).state, 'cancelled');
  }
});

test('R6.3 同步重试落账并播报，取消待决结果 deferred 且不播报', async (t) => {
  const f = await fixture(t);
  const deferredRetry = deferred<AgentReplyView>();
  const deferredEntered = deferred<void>();
  const host = makeHost(async (_text, _image, _note, _turn) => {
    if (host.replies.length === 1 || host.replies.length === 3) return ASYNC_JOB;
    if (host.replies.length === 4) {
      deferredEntered.resolve();
      return deferredRetry.promise;
    }
    return { text: '同步重试答复', speech: '同步重试答复' };
  });
  const pipeline = f.assemble('cascade', host);
  const heard: string[] = [];
  pipeline.agent.setAnnouncer?.((speech) => heard.push(speech));

  await valueWithin(userTurn(pipeline, 'cascade', '同步重试的初次移交'));
  const original = noteIdentity(host.replies[0]?.[2]);
  host.announce(taskEnvelope(original, CHILD, '原始失败'), original, JOB, CHILD, { status: 'failed' });
  await nextTurn();
  heard.length = 0;
  const retryMethod = pipeline.agent.retryBackgroundTask;
  assert.ok(retryMethod);
  const successfulRetry = await valueWithin(retryMethod.call(pipeline.agent, original.taskId));
  await nextTurn();
  assert.equal(successfulRetry.outcome, 'dispatched');
  const successfulRef = noteIdentity(host.replies[1]?.[2]);
  assert.equal(attempt(f.ledger, successfulRef).state, 'completed');
  assert.equal(attempt(f.ledger, successfulRef).result?.summary, '同步重试答复');
  assert.deepEqual(heard, ['同步重试答复']);
  assert.equal(f.ledger.outbox.listPending().filter((entry) => entry.sourceRefs.some((ref) =>
    ref.taskId === successfulRef.taskId && ref.attemptId === successfulRef.attemptId)).length, 1);

  await valueWithin(userTurn(pipeline, 'cascade', '取消待决的第二次初始移交', 3));
  const cancelOriginal = noteIdentity(host.replies[2]?.[2]);
  host.announce(taskEnvelope(cancelOriginal, CHILD, '第二次原始失败'), cancelOriginal, JOB, CHILD, { status: 'failed' });
  await nextTurn();
  heard.length = 0;
  const deferredRetryPromise = retryMethod.call(pipeline.agent, cancelOriginal.taskId);
  assert.equal(await completesWithin(deferredEntered.promise), true, '取消待决重试必须直达 dsh');
  const deferredRef = noteIdentity(host.replies[3]?.[2]);
  assert.equal(f.ledger.requestCancel(deferredRef.taskId, deferredRef.attemptId, 'cancel pending'), true);
  deferredRetry.resolve({ text: '取消待决的同步答复', speech: '取消待决的同步答复' });
  assert.equal(await completesWithin(deferredRetryPromise), true, '取消待决结果写入后 retry 应结束');
  await nextTurn();
  assert.equal(attempt(f.ledger, deferredRef).state, 'running');
  assert.equal(attempt(f.ledger, deferredRef).deferredResult?.summary, '取消待决的同步答复');
  assert.deepEqual(heard, []);
  assert.equal(f.ledger.outbox.listPending().some((entry) => entry.sourceRefs.some((ref) =>
    ref.taskId === deferredRef.taskId && ref.attemptId === deferredRef.attemptId)), false);
});

test('R6.4 共享信封格式固定，Bus 拒绝 BOM、信封元信息冲突與未确认 delegated 回调', async (t) => {
  const ref = { taskId: 'format-task', attemptId: 'format-attempt' };
  const template = [
    '完成后必须向主会话回报，并原样保留下面这个多行信封（字段名与顺序不要变，身份不要留空）：',
    '【TASK_RESULT】',
    `taskId=${ref.taskId}`,
    `attemptId=${ref.attemptId}`,
    'childId=<本次 child 的 id>',
    'body=<完整结果，可跨多行>',
    '信封只用于路由，不是给用户念的正文。',
  ].join('\n');
  assert.equal(formatTaskResultEnvelopeNote(ref, undefined), template);
  assert.equal(formatTaskResultEnvelopeNote(ref, '既有注记'), `既有注记\n\n${template}`);

  const f = await fixture(t);
  const logs: string[] = [];
  const bus = busFor(f.ledger, logs);
  t.after(() => bus.dispose());
  const baseBinding = { kind: 'continuable_subagent', asyncTargetId: CHILD, childId: CHILD, delegated: true } satisfies PersistedHandoffBinding;
  const malformedSeed = seedRetry(f.ledger, 'bom-malformed', baseBinding);
  bus.adoptRetryHandoff(
    retryInput(malformedSeed.next, malformedSeed.previousHandoff!),
    adopted(malformedSeed.next, CHILD, 'continuable_subagent'),
  );
  const beforeMalformed = readFileSync(f.file, 'utf8');
  const malformed = [
    '\uFEFF【TASK_RESULT】',
    `taskId=${malformedSeed.next.taskId}`,
    `attemptId=${malformedSeed.next.attemptId}`,
    `childId=${CHILD}`,
    'body=',
  ].join('\n');
  bus.ingestExternalAnnouncement(malformed, undefined, QUERY, CHILD, {
    ...malformedSeed.next, childId: CHILD, targetId: CHILD,
  });
  assert.equal(readFileSync(f.file, 'utf8'), beforeMalformed);
  assert.equal(attempt(f.ledger, malformedSeed.next).result, undefined);
  assert.equal(f.ledger.outbox.listPending().some((entry) => entry.sourceRefs.some((source) =>
    source.taskId === malformedSeed.next.taskId && source.attemptId === malformedSeed.next.attemptId)), false);

  const seeded = seedRetry(f.ledger, 'meta-conflict', baseBinding);
  bus.adoptRetryHandoff(retryInput(seeded.next, seeded.previousHandoff!), adopted(seeded.next, CHILD, 'continuable_subagent'));
  const body = taskEnvelope(seeded.next, CHILD, '不得落账正文');
  const beforeConflict = readFileSync(f.file, 'utf8');
  for (const meta of [
    { ...seeded.next, childId: CHILD, targetId: CHILD, taskId: 'different-task' },
    { ...seeded.next, childId: CHILD, targetId: CHILD, attemptId: 'different-attempt' },
    { ...seeded.next, childId: 'different-child', targetId: CHILD },
  ]) {
    bus.ingestExternalAnnouncement(body, undefined, QUERY, CHILD, meta);
    assert.equal(readFileSync(f.file, 'utf8'), beforeConflict);
  }
  assert.deepEqual(f.ledger.outbox.listAll(), []);

  const notDelegated = seedRetry(f.ledger, 'delegated-guard', baseBinding);
  const beforeUnconfirmed = readFileSync(f.file, 'utf8');
  bus.ingestExternalAnnouncement(
    taskEnvelope(notDelegated.next, CHILD, '未确认正文'),
    undefined,
    QUERY,
    CHILD,
    { ...notDelegated.next, childId: CHILD, targetId: CHILD },
  );
  assert.equal(attempt(f.ledger, notDelegated.next).result, undefined,
    '非活动外部移交中的 delegated:false 回调必须直接拒绝');
  assert.equal(readFileSync(f.file, 'utf8'), beforeUnconfirmed);
  const token = bus.beginExternalHandoff(notDelegated.next);
  bus.ingestExternalAnnouncement(
    taskEnvelope(notDelegated.next, CHILD, '活动移交早到正文'),
    undefined,
    QUERY,
    CHILD,
    { ...notDelegated.next, childId: CHILD, targetId: CHILD },
  );
  const preAdoption = readFileSync(f.file, 'utf8');
  assert.equal(attempt(f.ledger, notDelegated.next).result, undefined);
  assert.equal(readFileSync(f.file, 'utf8'), preAdoption);
  const adoptedResult = bus.adoptRetryHandoff(
    retryInput(notDelegated.next, notDelegated.previousHandoff!),
    { ...adopted(notDelegated.next, CHILD, 'continuable_subagent'), handoffToken: token },
  );
  assert.deepEqual(adoptedResult, { ok: true });
  assert.equal(attempt(f.ledger, notDelegated.next).result?.summary, '活动移交早到正文');
  assert.ok(logs.some((line) => line.includes('信封') || line.includes('回调')));
});

test('R6.5 Cascade 桥接只保留薄适配，40 个移交全部存活到真实回调', async (t) => {
  const bridgeSource = readFileSync(new URL('../src/pipelines/cascade-ledger-bridge.ts', import.meta.url), 'utf8');
  const busSource = readFileSync(new URL('../src/background-task-bus.ts', import.meta.url), 'utf8');
  const duplicateState = /\b(?:UnboundHostEventInbox|settleNativeCandidateToLedger|findAwaitingSpeechCandidates|isAttemptAwaitingSpeech|trySettleNativeEvidenceAnnouncement|awaitingTurns|stagedTargetSeq)\b/;
  assert.ok(/BackgroundTaskBus/.test(bridgeSource), '桥接必须委托 BackgroundTaskBus');
  assert.ok(/formatTaskResultEnvelopeNote/.test(bridgeSource), '桥接必须复用共享信封格式化器');
  assert.equal(duplicateState.test(bridgeSource), false, '桥接不得保留重复的收件箱与结算状态');
  assert.ok(bridgeSource.split(/\r?\n/u).length <= 300);
  assert.ok(/\bsettleNativeCandidateToLedger\s*\(/.test(busSource));
  assert.ok(/\bfindAwaitingSpeechCandidates\s*\(/.test(busSource));
  assert.ok(/\bisAttemptAwaitingSpeech\s*\(/.test(busSource));
  assert.ok(/maxAsyncPending\s*:\s*Number\.MAX_SAFE_INTEGER/.test(bridgeSource));
  assert.equal(/asyncTimeoutMs\s*:/.test(bridgeSource), false);
  assert.equal(/runner\.execute\s*\(/.test(bridgeSource), false);

  const f = await fixture(t);
  const replies: AgentReplyView[] = Array.from({ length: 40 }, (_unused, index) => ({
    text: '[ASYNC]',
    speech: '',
    asyncDispatched: true,
    asyncKind: 'job',
    asyncTargetId: `capacity-job-${index}`,
  }));
  const host = makeHost(async () => replies[host.replies.length - 1] ?? ASYNC_JOB);
  const pipeline = f.assemble('cascade', host);
  const refs: AttemptRef[] = [];
  for (let index = 0; index < 40; index += 1) {
    await valueWithin(userTurn(pipeline, 'cascade', `capacity-${index}`, index + 1));
    refs.push(noteIdentity(host.replies[index]?.[2]));
  }
  await nextTurn();
  assert.deepEqual(refs.map((ref) => attempt(f.ledger, ref).state), Array.from({ length: 40 }, () => 'running'));
  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index];
    assert.ok(ref);
    const targetId = `capacity-job-${index}`;
    host.announce(taskEnvelope(ref, CHILD, `完成 ${index}`), ref, targetId, CHILD);
  }
  await nextTurn();
  assert.deepEqual(refs.map((ref) => attempt(f.ledger, ref).state), Array.from({ length: 40 }, () => 'completed'));
  const pending: readonly PersistedAnnouncement[] = f.ledger.outbox.listPending();
  assert.equal(pending.length, 40);
});
