import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { AnnounceStore } from '../src/announce-store.ts';
import type { AnnounceItem } from '../src/app/dialog.ts';
import type { BackgroundTaskLedger, HandoffInput, TaskLedgerEvent } from '../src/background-task-ledger.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import {
  silentTts, type AgentAnnouncer, type AgentProvider, type AgentReplyView, type AnnounceMeta,
} from '../src/providers.ts';
import type { AssembledStreamingPipeline } from '../src/runtime/pipeline-assembly.ts';
import type { ContinuationInput, ContinuationResult } from '../src/subagent-continuation.ts';

type Key = { readonly taskId: string; readonly attemptId: string };
type Mode = 'live' | 'cascade' | 'cascade-fast';
type RetryOutcome =
  | (Key & { readonly outcome: 'dispatched' | 'continuing' })
  | (Key & { readonly outcome: 'unknown'; readonly reason: string })
  | { readonly outcome: 'rejected'; readonly taskId: string; readonly attemptId?: string; readonly reason: string };
type Retry = (taskId: string, reason?: string) => Promise<RetryOutcome>;

const CASCADE_MODES = ['cascade', 'cascade-fast'] as const;
const QUERY = '请帮我核对这次测试报告的完整结果';
const CHILD = 'fixture-child';
const PARENT = 'fixture-parent';
const NOTE = '设备状态注记';
const ASYNC = { text: '[ASYNC]', speech: '', asyncDispatched: true } satisfies AgentReplyView;
const CHILD_REPLY = {
  ...ASYNC, asyncKind: 'continuable_subagent', asyncTargetId: CHILD,
  asyncChildId: CHILD, asyncParentSessionId: PARENT,
} satisfies AgentReplyView;
const CHILD_HANDOFF = {
  kind: 'continuable_subagent', asyncTargetId: CHILD, childId: CHILD, delegated: true,
  parentSessionId: PARENT, dshSessionId: PARENT,
} satisfies HandoffInput;
const JOB = 'fixture-job';
const JOB_REPLY = { ...ASYNC, asyncKind: 'job', asyncTargetId: JOB } satisfies AgentReplyView;

function scriptedDsh(
  reply: AgentProvider['reply'] = async () => ({ text: '已核对', speech: '已核对' }),
  continueSubagent?: NonNullable<AgentProvider['continueSubagent']>,
) {
  let announcer: AgentAnnouncer | null = null;
  const replies: Array<Parameters<AgentProvider['reply']>> = [];
  const continuations: ContinuationInput[] = [];
  const cancels: string[] = [];
  const agent: AgentProvider = {
    name: 'fixture-dsh',
    sessionId: PARENT,
    reply(...args) { replies.push(args); return reply(...args); },
    setAnnouncer(cb) { announcer = cb; },
    cancelTurn() { cancels.push('cancelTurn'); },
    interruptTurn() { cancels.push('interruptTurn'); },
    ...(continueSubagent === undefined ? {} : {
      continueSubagent(input: ContinuationInput) {
        continuations.push(input);
        return continueSubagent(input);
      },
    }),
  };
  return {
    agent, replies, continuations, cancels,
    get announcer() { return announcer; },
    emit(key: Key, speech: string, targetId?: string, childId = CHILD) {
      // VoiceAgent 已剥去正文外的信封，targetId 来自另一条宿主证据。
      const callback = announcer;
      assert.ok(callback, 'dsh 应保留账本回调路由');
      assert.doesNotThrow(() => callback(speech, 'happy', {
        ...key, childId, deliveryId: deliveryId(key), ...(targetId === undefined ? {} : { targetId }),
      }));
    },
  };
}

async function fixture(t: TestContext) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network call in ledger fixture'); });
  const ledgerModule = await import('../src/background-task-ledger.ts');
  const assembly = await import('../src/runtime/pipeline-assembly.ts');
  assert.equal(typeof ledgerModule.PersistentTaskLedger, 'function');
  assert.equal(typeof ledgerModule.PersistentTaskLedger.open, 'function');
  assert.equal(typeof ledgerModule.recoverPendingAnnouncements, 'function');
  assert.equal(typeof assembly.assembleStreamingAgent, 'function');
  const dir = mkdtempSync(join(tmpdir(), 'cascade-ledger-r2-'));
  const file = join(dir, 'tasks.jsonl');
  const announceFile = join(dir, 'announce.jsonl');
  const pipelines: Array<() => void> = [];
  let closeLedger: (() => void) | undefined;
  t.after(() => {
    try {
      for (const dispose of pipelines.reverse()) dispose();
    } finally {
      try {
        closeLedger?.();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const ledger = ledgerModule.PersistentTaskLedger.open({ file, processEpoch: 'fixture-epoch' });
  closeLedger = () => ledger.close();
  const store = AnnounceStore.open({ file: announceFile });
  assert.ok(store);
  const bytes = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  const events = () => bytes().split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as TaskLedgerEvent);
  function streamingFrom(mode: Mode, host: ReturnType<typeof scriptedDsh>, withLedger = true) {
    const env = mode === 'live'
      ? { VOICE_PIPELINE: 'live', LIVE_API_KEY: 'fixture-key', VOICE_REFINE_ASR_CORPUS: '0' }
      : mode === 'cascade-fast'
        ? { VOICE_PIPELINE: 'cascade', FAST_LANE_API_KEY: 'fixture-key' }
        : { VOICE_PIPELINE: 'cascade', FAST_LANE: '0' };
    const plan = assembly.assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
    let pipeline!: AssembledStreamingPipeline;
    assert.doesNotThrow(() => {
      pipeline = assembly.assembleStreamingAgent({
        plan, env, dshAgent: host.agent, tts: silentTts(16_000), activity: { last: 0, inflight: 0 },
        memory: () => '', taskStatus: () => '', audit: () => {}, log: () => {}, speculate: false,
        announceStore: store, refineAsr: null, ...(withLedger ? { ledger } : {}),
      });
    });
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      pipeline.dispose();
    };
    pipelines.push(() => {
      try { dispose(); } finally { host.agent.setAnnouncer?.(null); }
    });
    return { ...pipeline, dispose };
  }
  return { ledger, store, bytes, events, streamingFrom, recover: () => ledgerModule.recoverPendingAnnouncements(ledger, store) };
}

function deliveryId(key: Key): string { return `${key.taskId}:${key.attemptId}`; }

function identity(value: Pick<AnnounceMeta, 'taskId' | 'attemptId' | 'deliveryId'> | undefined) {
  return [value?.taskId, value?.attemptId, value?.deliveryId];
}

function attempt(ledger: BackgroundTaskLedger, key: Key) {
  const value = ledger.get(key.taskId)?.attempts.find((entry) => entry.attemptId === key.attemptId);
  assert.ok(value, `缺少 attempt ${deliveryId(key)}`);
  return value;
}

function seedRunning(ledger: BackgroundTaskLedger, taskId: string, handoff?: HandoffInput, silent = false): Key {
  const key = ledger.create({ taskId, attemptId: 'first-attempt', query: QUERY, source: 'early_rule', silent });
  ledger.start(key.taskId, key.attemptId);
  if (handoff !== undefined) ledger.bindHandoff(key.taskId, key.attemptId, handoff);
  return key;
}

function finish(ledger: BackgroundTaskLedger, key: Key, summary: string): void {
  assert.deepEqual(ledger.recordResult(key.taskId, key.attemptId, {
    attemptId: key.attemptId, status: 'completed', summary,
  }), { outcome: 'recorded', deliveryId: deliveryId(key) });
}

function noteIdentity(note: string | undefined): Key {
  const match = /(?:^|\r?\n)【TASK_RESULT】\r?\ntaskId=([^\r\n]+)\r?\nattemptId=([^\r\n]+)\r?\nchildId=[^\r\n]+\r?\nbody=[^\r\n]+/u.exec(note ?? '');
  const taskId = match?.[1]?.trim();
  const attemptId = match?.[2]?.trim();
  assert.ok(taskId && attemptId, 'dsh 注记必须携带多行任务信封及实际身份');
  return { taskId, attemptId };
}

async function userTurn(pipeline: AssembledStreamingPipeline, mode: Mode, note?: string, no = 1): Promise<void> {
  if (mode === 'cascade-fast') {
    const engine = pipeline.engine;
    assert.ok(engine);
    // 图片由既有路由直接交给 dsh，覆盖快车道装配的正常引擎入口。
    await assert.doesNotReject(async () => {
      for await (const _event of engine.respond({
        text: QUERY, no: asTurnNo(no), baseCommitSeq: asCommitSeq(0), startedAtMs: 0,
        hasImage: true, image: { mime: 'image/png', bytes: Buffer.from([1]) },
        ...(note === undefined ? {} : { note }),
      }, new AbortController().signal)) {
        // Drain foreground output. Background delivery is driven by the host callback.
      }
    });
  } else {
    await assert.doesNotReject(async () => { await pipeline.agent.reply(QUERY, undefined, note); });
  }
  await nextTurn();
}

function retryCapability(agent: AgentProvider): unknown {
  return (agent as unknown as { readonly retryBackgroundTask?: unknown }).retryBackgroundTask;
}

async function retry(agent: AgentProvider, taskId: string, reason?: string): Promise<RetryOutcome> {
  const fn = retryCapability(agent);
  assert.equal(typeof fn, 'function', '带账本的 assembled agent 必须暴露 retryBackgroundTask');
  return await Promise.resolve().then(() => (fn as Retry).call(agent, taskId, reason)).catch((error: unknown) => {
    assert.fail(`retryBackgroundTask 应返回结构化结果，实际抛错 ${String(error)}`);
  });
}

test('S17.1 Cascade 在交给 dsh 前给每个用户轮传入信封身份，legacy 注记原样传递', async (t) => {
  const f = await fixture(t);
  for (const mode of CASCADE_MODES) {
    const legacy = scriptedDsh();
    await userTurn(f.streamingFrom(mode, legacy, false), mode, NOTE);
    assert.equal(legacy.replies.length, 1);
    assert.equal(legacy.replies[0]?.[2], NOTE);

    const durable = scriptedDsh();
    const pipeline = f.streamingFrom(mode, durable);
    await userTurn(pipeline, mode, NOTE);
    await userTurn(pipeline, mode, NOTE, 2);
    assert.equal(durable.replies.length, 2);
    const keys = durable.replies.map(([query, _image, note]) => {
      assert.equal(query, QUERY);
      assert.ok(note?.includes(NOTE), '既有注记应透传');
      return noteIdentity(note);
    });
    assert.notEqual(keys[0]?.taskId, keys[1]?.taskId);
    assert.notEqual(keys[0]?.attemptId, keys[1]?.attemptId);
    assert.deepEqual(f.events(), [], '同步用户轮没有后台账本事件');
  }
});

test('S17.2 Cascade 只持久化有宿主证据的异步移交，并沿用 dsh 注记中的身份', async (t) => {
  const f = await fixture(t);
  for (const mode of CASCADE_MODES) {
    const beforeSync = f.bytes();
    await userTurn(f.streamingFrom(mode, scriptedDsh()), mode);
    assert.equal(f.bytes(), beforeSync, '同步回复不写账本');

    for (const reply of [
      ASYNC,
      { ...ASYNC, asyncTargetId: JOB },
      { ...ASYNC, asyncTargetId: CHILD, asyncKind: 'continuable_subagent' as const },
    ]) {
      const before = f.events().length;
      await userTurn(f.streamingFrom(mode, scriptedDsh(async () => reply)), mode);
      assert.ok(f.events().slice(before).every((event) => event.type !== 'attempt.handoff'), '缺宿主证据不得绑定');
    }
    for (const reply of [CHILD_REPLY, JOB_REPLY]) {
      const before = f.events().length;
      const atReply: number[] = [];
      const host = scriptedDsh(async () => { atReply.push(f.events().length); return reply; });
      await userTurn(f.streamingFrom(mode, host), mode);
      const written = f.events().slice(before);
      assert.deepEqual(written.map((entry) => entry.type), ['task.created', 'attempt.started', 'attempt.handoff']);
      assert.deepEqual(atReply, [before], '有移交证据之前不写账');
      const key = noteIdentity(host.replies[0]?.[2]);
      assert.deepEqual(written.map(({ taskId, attemptId }) => ({ taskId, attemptId })), [key, key, key]);
      assert.equal(f.ledger.get(key.taskId)?.query, QUERY);
      const active = attempt(f.ledger, key);
      assert.equal(active.state, 'running');
      assert.equal(active.delegated, true);
      assert.equal(active.handoff, reply.asyncKind);
      assert.equal(active.asyncTargetId, reply.asyncTargetId);
      if (reply.asyncKind === 'continuable_subagent') {
        assert.deepEqual([active.childId, active.parentSessionId, active.dshSessionId], [CHILD, PARENT, PARENT]);
        f.ledger.markUnknown(key.taskId, key.attemptId, 'fixture process lost');
        assert.equal(f.ledger.canContinue(key.taskId), true);
      }
    }
  }
});

test('S17.3 Cascade 先严格验回调身份并写结果，再在线播报或离线幂等入队', async (t) => {
  const f = await fixture(t);
  const online = seedRunning(f.ledger, 'online', CHILD_HANDOFF);
  const offline = seedRunning(f.ledger, 'offline', CHILD_HANDOFF);
  const deferred = seedRunning(f.ledger, 'deferred', CHILD_HANDOFF);
  assert.equal(f.ledger.requestCancel(deferred.taskId, deferred.attemptId, 'fixture cancel'), true);
  const host = scriptedDsh();
  const pipeline = f.streamingFrom('cascade', host);
  const spoken: unknown[] = [];
  const setAnnouncer = pipeline.agent.setAnnouncer;
  assert.ok(setAnnouncer);
  setAnnouncer.call(pipeline.agent, (speech, emotion, meta) => {
    spoken.push([speech, emotion, identity(meta), f.events().at(-1)?.type, attempt(f.ledger, online).delivery?.state]);
  });
  const before = f.bytes();
  host.emit(online, '缺少独立宿主目标');
  host.emit(online, '宿主目标不符', JOB);
  host.emit(online, '信封 child 不符', CHILD, 'other-child');
  host.emit({ ...online, attemptId: 'foreign-attempt' }, '尝试不符', CHILD);
  await nextTurn();
  assert.deepEqual(spoken, []);
  assert.equal(f.bytes(), before);
  assert.deepEqual(f.store.claim(), []);

  host.emit(online, '在线结果', CHILD);
  host.emit(online, '重复结果', CHILD);
  await nextTurn();
  assert.deepEqual(spoken, [[
    '在线结果', 'happy', [online.taskId, online.attemptId, deliveryId(online)], 'attempt.result', 'pending',
  ]]);
  assert.deepEqual(f.store.claim(), []);

  setAnnouncer.call(pipeline.agent, null);
  const atPush: Array<string | undefined> = [];
  const push = f.store.push.bind(f.store);
  t.mock.method(f.store, 'push', (...args: Parameters<AnnounceStore['push']>) => {
    atPush.push(f.events().at(-1)?.type);
    return push(...args);
  });
  host.emit(offline, '离线目标不符', JOB);
  host.emit(deferred, '取消待决暂存', CHILD);
  await nextTurn();
  assert.deepEqual(atPush, []);
  assert.deepEqual(f.store.claim(), []);
  assert.equal(attempt(f.ledger, deferred).deferredResult?.summary, '取消待决暂存');

  host.emit(offline, '离线结果', CHILD);
  host.emit(offline, '重复离线结果', CHILD);
  await nextTurn();
  assert.deepEqual(atPush, ['attempt.result']);
  assert.deepEqual(f.store.claim().map((entry) => [entry.text, entry.emotion, identity(entry)]), [
    ['离线结果', 'happy', [offline.taskId, offline.attemptId, deliveryId(offline)]],
  ]);
  assert.equal(attempt(f.ledger, offline).delivery?.state, 'pending');
});

test('S17.4 Cascade 用恢复条目的 deliveryId 结算播完、打断和清空，失败仍待播', async (t) => {
  const f = await fixture(t);
  const keys = ['spoken', 'interrupted', 'dropped', 'failed', 'already-settled', 'silent']
    .map((label) => seedRunning(f.ledger, label, undefined, label === 'silent'));
  for (const key of keys) finish(f.ledger, key, key.taskId);
  assert.equal(f.recover(), 5);
  const backlog = f.store.claim();
  const item = (taskId: string): AnnounceItem => {
    const entry = backlog.find((value) => value.taskId === taskId);
    assert.ok(entry);
    return { ...entry, speech: entry.text };
  };
  const pipeline = f.streamingFrom('cascade-fast', scriptedDsh());
  const { shouldSkipAnnounce, onFallbackAnnounceSpoken, onAnnounceDropped, onAnnounceFailed } = pipeline;
  assert.equal(typeof shouldSkipAnnounce, 'function');
  assert.ok(shouldSkipAnnounce && onFallbackAnnounceSpoken && onAnnounceDropped && onAnnounceFailed);
  assert.deepEqual(backlog.map((entry) => shouldSkipAnnounce({ ...entry, speech: entry.text })), [false, false, false, false, false]);

  const stale = keys[4]!;
  f.ledger.recordDelivery(stale.taskId, stale.attemptId, deliveryId(stale), 'spoken');
  assert.equal(shouldSkipAnnounce(item(stale.taskId)), true, '应读账本后来发生的结算');
  const silent = keys[5]!;
  assert.equal(shouldSkipAnnounce({ ...silent, speech: '静默结果', deliveryId: deliveryId(silent) }), true);

  const before = f.events().length;
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(item('spoken'), false));
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(item('interrupted'), true));
  assert.doesNotThrow(() => onAnnounceDropped(item('dropped')));
  assert.doesNotThrow(() => onAnnounceFailed(item('failed'), new Error('fixture playback failure')));
  assert.deepEqual(f.events().slice(before).map(({ type, taskId, attemptId }) => [type, taskId, attemptId]),
    ['spoken', 'interrupted', 'dropped'].map((state) => [`delivery.${state}`, state, 'first-attempt']));
  assert.deepEqual(keys.map((key) => attempt(f.ledger, key).delivery?.state),
    ['spoken', 'interrupted', 'dropped', 'pending', 'spoken', 'silent']);
  assert.deepEqual(['spoken', 'interrupted', 'dropped', 'failed'].map((state) => shouldSkipAnnounce(item(state))),
    [true, true, true, false]);
});

test('S17.5 Cascade dispose 保留执行与取消待确认状态，并吸收迟到回调', async (t) => {
  const f = await fixture(t);
  const running = seedRunning(f.ledger, 'running', CHILD_HANDOFF);
  const pending = seedRunning(f.ledger, 'cancel-pending', CHILD_HANDOFF);
  assert.equal(f.ledger.requestCancel(pending.taskId, pending.attemptId, 'fixture cancel'), true);
  assert.equal(f.ledger.recordResult(pending.taskId, pending.attemptId, {
    attemptId: pending.attemptId, status: 'completed', summary: '保留暂存结果',
  }).outcome, 'deferred');
  f.ledger.markUnknown(pending.taskId, pending.attemptId, 'fixture process lost');
  const host = scriptedDsh(async () => JOB_REPLY);
  const pipeline = f.streamingFrom('cascade-fast', host);
  await userTurn(pipeline, 'cascade-fast');
  const heard: string[] = [];
  pipeline.agent.setAnnouncer?.((speech) => { heard.push(speech); });
  const late = host.announcer;
  assert.ok(late);
  const before = f.bytes();
  assert.doesNotThrow(() => pipeline.dispose());
  assert.doesNotThrow(() => late('关停后迟到结果', undefined, {
    ...running, childId: CHILD, targetId: CHILD, deliveryId: deliveryId(running),
  }));
  await nextTurn();
  assert.deepEqual(heard, []);
  assert.deepEqual(host.cancels, []);
  assert.equal(f.bytes(), before, '关停与迟到回调不能追加取消、终态或投递事件');
  assert.equal(attempt(f.ledger, running).state, 'running');
  const recovered = attempt(f.ledger, pending);
  assert.deepEqual([recovered.state, recovered.cancelRequested, recovered.deferredResult?.summary],
    ['unknown', true, '保留暂存结果']);
  assert.deepEqual(f.store.claim(), []);
});

test('S18.1 Live 与 Cascade 只在有账本时开放重试，并拒绝非法前置状态', async (t) => {
  const f = await fixture(t);
  const queued = f.ledger.create({ taskId: 'queued', query: QUERY, source: 'early_rule', silent: false });
  const running = seedRunning(f.ledger, 'running', CHILD_HANDOFF);
  const cancelling = seedRunning(f.ledger, 'cancelling', CHILD_HANDOFF);
  assert.equal(f.ledger.requestCancel(cancelling.taskId, cancelling.attemptId, 'fixture cancel'), true);
  f.ledger.markUnknown(cancelling.taskId, cancelling.attemptId, 'fixture process lost');
  const before = f.bytes();

  for (const mode of ['live', ...CASCADE_MODES] as const) {
    assert.equal(retryCapability(f.streamingFrom(mode, scriptedDsh(), false).agent), undefined);
  }
  for (const mode of ['live', ...CASCADE_MODES] as const) {
    const host = scriptedDsh(undefined, async () => ({ outcome: 'accepted', targetId: CHILD }));
    const { agent } = f.streamingFrom(mode, host);
    for (const taskId of ['missing', queued.taskId, running.taskId, cancelling.taskId]) {
      const result = await retry(agent, taskId);
      assert.equal(result.outcome, 'rejected');
      assert.equal(result.taskId, taskId);
      assert.ok(result.reason.trim());
    }
    await nextTurn();
    assert.deepEqual(host.replies, []);
    assert.deepEqual(host.continuations, []);
    assert.equal(f.bytes(), before);
  }
});

test('S18.2 先持久化 retry 与 start，再让宿主看到新的活动尝试', async (t) => {
  const f = await fixture(t);
  const old = seedRunning(f.ledger, 'retry-order', CHILD_HANDOFF);
  f.ledger.markUnknown(old.taskId, old.attemptId, 'fixture process lost');
  const before = f.events().length;
  const reason = 'fixture explicit retry confirmation';
  const observed: unknown[] = [];
  const host = scriptedDsh(undefined, async (input) => {
    observed.push([
      f.ledger.get(old.taskId)?.activeAttemptId,
      attempt(f.ledger, old).supersededBy,
      attempt(f.ledger, { taskId: old.taskId, attemptId: input.newAttemptId }).state,
      f.events().slice(before).map((entry) => [entry.type, entry.attemptId]),
    ]);
    return { outcome: 'accepted', targetId: CHILD };
  });
  const { agent } = f.streamingFrom('cascade-fast', host);
  const result = await retry(agent, old.taskId, reason);
  assert.equal(result.outcome, 'continuing');
  assert.equal(result.taskId, old.taskId);
  assert.notEqual(result.attemptId, old.attemptId);
  assert.deepEqual(observed, [[result.attemptId, result.attemptId, 'running', [
    ['attempt.retry_started', result.attemptId], ['attempt.started', result.attemptId],
  ]]]);
  const event = f.events()[before];
  assert.ok(event?.type === 'attempt.retry_started' && 'reason' in event.payload);
  assert.equal(event.payload.reason, reason);
  assert.equal(attempt(f.ledger, old).state, 'unknown');
});

test('S18.3 可续作任务按宿主的 accepted、rejected、unknown 或缺失能力收口', async (t) => {
  const f = await fixture(t);
  const outcomes: ReadonlyArray<readonly [ContinuationResult | undefined, RetryOutcome['outcome'], string]> = [
    [{ outcome: 'accepted', targetId: CHILD }, 'continuing', 'attempt.handoff'],
    [{ outcome: 'rejected', reason: 'fixture rejected' }, 'rejected', 'attempt.result'],
    [{ outcome: 'unknown', reason: 'fixture disconnected' }, 'unknown', 'attempt.unknown'],
    [undefined, 'rejected', 'attempt.result'],
  ];
  for (const mode of ['live', 'cascade'] as const) {
    for (const [answer, expected, finalEvent] of outcomes) {
      const old = seedRunning(f.ledger, `${mode}-${answer?.outcome ?? 'no-capability'}`, CHILD_HANDOFF);
      f.ledger.markUnknown(old.taskId, old.attemptId, 'fixture process lost');
      assert.equal(f.ledger.canContinue(old.taskId), true);
      const before = f.events().length;
      const host = scriptedDsh(undefined, answer === undefined ? undefined : async () => answer);
      const { agent } = f.streamingFrom(mode, host);
      await nextTurn();
      assert.equal(f.events().length, before, '装配恢复不触发续作');
      assert.deepEqual(host.continuations, []);
      assert.deepEqual(host.replies, []);

      const result = await retry(agent, old.taskId);
      await nextTurn();
      assert.equal(result.outcome, expected);
      assert.equal(result.taskId, old.taskId);
      const fresh = f.ledger.get(old.taskId)?.activeAttemptId;
      assert.ok(fresh && fresh !== old.attemptId);
      assert.equal(result.attemptId, fresh);
      assert.deepEqual(host.replies, []);
      assert.deepEqual(host.continuations, answer === undefined ? [] : [{
        taskId: old.taskId, oldAttemptId: old.attemptId, newAttemptId: fresh,
        childId: CHILD, parentSessionId: PARENT, query: QUERY, reason: 'user_retry',
      }]);
      assert.deepEqual(f.events().slice(before).map((entry) => [entry.type, entry.attemptId]),
        ['attempt.retry_started', 'attempt.started', finalEvent].map((type) => [type, fresh]));
      const active = attempt(f.ledger, { taskId: old.taskId, attemptId: fresh });
      assert.deepEqual([active.handoff, active.asyncTargetId, active.childId, active.parentSessionId, active.dshSessionId],
        ['continuable_subagent', CHILD, CHILD, PARENT, PARENT]);
      if (expected === 'continuing') {
        assert.deepEqual([active.state, active.delegated, active.result], ['running', true, undefined]);
      } else if (expected === 'rejected') {
        assert.deepEqual([active.state, active.result?.status, active.result?.attemptId, active.delivery?.state, active.delivery?.deliveryId],
          ['failed', 'failed', fresh, 'pending', `${old.taskId}:${fresh}`]);
      } else {
        assert.deepEqual([active.state, active.delegated === true, active.result, active.delivery],
          ['unknown', false, undefined, undefined]);
      }
    }
  }
});

test('S18.4 非续作任务用原查询与新 attempt 派发，回调沿用新的 deliveryId', async (t) => {
  const f = await fixture(t);
  const jobHandoff = { kind: 'job', asyncTargetId: JOB, delegated: true } satisfies HandoffInput;
  const cases: ReadonlyArray<{ mode: Mode; label: string; handoff?: HandoffInput }> = [
    { mode: 'live', label: 'no-host' },
    { mode: 'cascade', label: 'no-host' },
    { mode: 'live', label: 'job', handoff: jobHandoff },
    { mode: 'cascade', label: 'job', handoff: jobHandoff },
  ];
  for (const { mode, label, handoff } of cases) {
    const old = seedRunning(f.ledger, `${mode}-redispatch-${label}`, handoff);
    f.ledger.markUnknown(old.taskId, old.attemptId, 'fixture process lost');
    assert.equal(f.ledger.canContinue(old.taskId), false);
    const before = f.events().length;
    const atHost: TaskLedgerEvent[][] = [];
    const host = scriptedDsh(async () => { atHost.push(f.events().slice(before)); return JOB_REPLY; },
      async () => ({ outcome: 'accepted', targetId: CHILD }));
    const pipeline = f.streamingFrom(mode, host);
    const result = await retry(pipeline.agent, old.taskId, 'fixture new execution');
    await nextTurn();
    assert.equal(result.outcome, 'dispatched');
    assert.equal(result.taskId, old.taskId);
    assert.notEqual(result.attemptId, old.attemptId);
    const fresh = { taskId: result.taskId, attemptId: result.attemptId };
    assert.equal(host.replies.length, 1);
    assert.equal(host.replies[0]?.[0], QUERY);
    assert.deepEqual(noteIdentity(host.replies[0]?.[2]), fresh);
    assert.deepEqual(host.continuations, []);
    assert.deepEqual(atHost.map((entries) => entries.map((event) => [event.type, event.attemptId])), [[
      ['attempt.retry_started', fresh.attemptId], ['attempt.started', fresh.attemptId],
    ]]);
    assert.deepEqual(f.events().slice(before).map(({ type, taskId, attemptId }) => [type, taskId, attemptId]),
      ['attempt.retry_started', 'attempt.started', 'attempt.handoff'].map((type) => [type, fresh.taskId, fresh.attemptId]));
    host.emit(fresh, '重新执行的结果', JOB);
    await nextTurn();
    assert.equal(attempt(f.ledger, fresh).delivery?.deliveryId, deliveryId(fresh));
    assert.equal(attempt(f.ledger, fresh).result?.summary, '重新执行的结果');
    assert.deepEqual(f.store.claim().filter((entry) => entry.taskId === fresh.taskId).map((entry) => entry.deliveryId),
      [deliveryId(fresh)]);
  }
});

test('S18.5 同 child 的被替代回调无效，历史 pending 与新结果可独立补播', async (t) => {
  const f = await fixture(t);
  const historical = seedRunning(f.ledger, 'history', CHILD_HANDOFF);
  finish(f.ledger, historical, '历史待播结果');
  const superseded = f.ledger.retry(historical.taskId, 'fixture previous retry');
  f.ledger.start(superseded.taskId, superseded.attemptId);
  f.ledger.bindHandoff(superseded.taskId, superseded.attemptId, CHILD_HANDOFF);
  f.ledger.markUnknown(superseded.taskId, superseded.attemptId, 'fixture process lost');
  assert.equal(f.recover(), 1);
  const host = scriptedDsh(undefined, async () => ({ outcome: 'unknown', reason: 'fixture disconnected' }));
  const pipeline = f.streamingFrom('cascade', host);
  const result = await retry(pipeline.agent, historical.taskId);
  assert.equal(result.outcome, 'unknown');
  const fresh = { taskId: result.taskId, attemptId: result.attemptId };
  const before = f.bytes();
  host.emit(superseded, '旧 attempt 的迟到结果', CHILD);
  await nextTurn();
  assert.equal(f.bytes(), before);
  assert.equal(attempt(f.ledger, superseded).result, undefined);
  assert.equal(attempt(f.ledger, fresh).state, 'unknown');
  assert.deepEqual(f.store.claim().map((entry) => entry.deliveryId), [deliveryId(historical)]);

  host.emit(fresh, '新 attempt 的结果', CHILD);
  await nextTurn();
  const entries = f.store.claim();
  assert.deepEqual(entries.map((entry) => [entry.deliveryId, entry.text]), [
    [deliveryId(historical), '历史待播结果'], [deliveryId(fresh), '新 attempt 的结果'],
  ]);
  const [oldEntry, newEntry] = entries;
  const { shouldSkipAnnounce, onFallbackAnnounceSpoken } = pipeline;
  assert.ok(oldEntry && newEntry && shouldSkipAnnounce && onFallbackAnnounceSpoken);
  const oldItem = { ...oldEntry, speech: oldEntry.text };
  const newItem = { ...newEntry, speech: newEntry.text };
  assert.equal(shouldSkipAnnounce(oldItem), false);
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(oldItem, false));
  assert.equal(shouldSkipAnnounce(oldItem), true);
  assert.equal(shouldSkipAnnounce(newItem), false);
  assert.equal(attempt(f.ledger, historical).delivery?.state, 'spoken');
  assert.equal(attempt(f.ledger, fresh).delivery?.state, 'pending');
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(newItem, false));
  assert.equal(attempt(f.ledger, fresh).delivery?.state, 'spoken');
});

// 覆盖矩阵
// S17.1 / R2-H1 → Cascade 在交给 dsh 前给每个用户轮传入信封身份，legacy 注记原样传递
// S17.2 / R2-H1 → Cascade 只持久化有宿主证据的异步移交，并沿用 dsh 注记中的身份
// S17.3 / R2-H1 → Cascade 先严格验回调身份并写结果，再在线播报或离线幂等入队
// S17.4 / R2-H1 → Cascade 用恢复条目的 deliveryId 结算播完、打断和清空，失败仍待播
// S17.5 / R2-H1 → Cascade dispose 保留执行与取消待确认状态，并吸收迟到回调
// S18.1 / R2-H2 / R2 新增冻结接口 → Live 与 Cascade 只在有账本时开放重试，并拒绝非法前置状态
// S18.2 / R2-H2 → 先持久化 retry 与 start，再让宿主看到新的活动尝试
// S18.3 / R2-H2 → 可续作任务按宿主的 accepted、rejected、unknown 或缺失能力收口
// S18.4 / R2-H2 → 非续作任务用原查询与新 attempt 派发，回调沿用新的 deliveryId
// S18.5 / R2-H2 → 同 child 的被替代回调无效，历史 pending 与新结果可独立补播
