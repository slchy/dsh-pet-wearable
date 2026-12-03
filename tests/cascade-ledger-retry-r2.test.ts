/**
 * Cascade / Live 账本与播报契约（Slice 2 永久回归）。
 *
 * 本文件只认 v2 契约，禁止回退到 Slice 2 已删除的旧形态：
 * - 执行身份只有 `(taskId, attemptId)`（`AttemptRef`），没有 `deliveryId`；
 * - handoff 字段全部在 `PersistedAttemptV2.binding` 下；
 * - 播报是独立 `AnnouncementOutbox` 条目，拥有随机 `announceId` 与
 *   `sourceRefs`，不再写 `announce.jsonl`，也没有 `claim()` / `recordDelivery`；
 * - 结果与待播条目在 `recordResult` 的同一批 WAL 里提交，播报出口只读
 *   `ledger.outbox`；跨重启恢复直接由账本回放，不再跨文件搬运。
 *
 * 这里保留的核心业务回归：同步轮不写账、只持久化有宿主证据的移交、
 * 严格校验回调身份、重试状态机、dispose 吸收迟到回调，以及跨重启后
 * 待播条目仍是同一条 `announceId`。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import type { PersistedAnnouncement } from '../src/announcement-outbox.ts';
import type { AnnounceItem } from '../src/app/dialog.ts';
import {
  FileBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
  type LedgerV2Event,
  type PersistedAttemptV2,
  type PersistedHandoffBinding,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import {
  silentTts, type AgentAnnouncer, type AgentProvider, type AgentReplyView, type AnnounceMeta,
} from '../src/providers.ts';
import type { AssembledStreamingPipeline } from '../src/runtime/pipeline-assembly.ts';
import type { ContinuationInput, ContinuationResult } from '../src/subagent-continuation.ts';
import type { AttemptRef } from '../src/task-identity.ts';

type Key = AttemptRef;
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
} satisfies PersistedHandoffBinding;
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
        ...key, childId, ...(targetId === undefined ? {} : { targetId }),
      }));
    },
  };
}

async function fixture(t: TestContext) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network call in ledger fixture'); });
  const ledgerModule = await import('../src/background-task-ledger-v2.ts');
  const assembly = await import('../src/runtime/pipeline-assembly.ts');
  assert.equal(typeof ledgerModule.FileBackgroundTaskLedgerV2, 'function');
  assert.equal(typeof ledgerModule.FileBackgroundTaskLedgerV2.open, 'function');
  assert.equal(typeof ledgerModule.parseTaskResultEnvelope, 'function');
  assert.equal(typeof assembly.assembleStreamingAgent, 'function');
  const dir = mkdtempSync(join(tmpdir(), 'cascade-ledger-r2-'));
  const file = join(dir, 'background-tasks.jsonl');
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
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'fixture-epoch' });
  closeLedger = () => ledger.close();
  const bytes = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  const events = () => bytes().split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerV2Event);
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
        refineAsr: null, ...(withLedger ? { ledger } : {}),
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
  return { ledger, file, bytes, events, streamingFrom };
}

function identity(value: Pick<AnnounceMeta, 'taskId' | 'attemptId' | 'announceId'> | undefined) {
  return [value?.taskId, value?.attemptId, value?.announceId];
}

function attempt(ledger: BackgroundTaskLedgerV2, key: Key): PersistedAttemptV2 {
  const value = ledger.get(key.taskId)?.attempts.find((entry) => entry.attemptId === key.attemptId);
  assert.ok(value, `缺少 attempt ${key.taskId}:${key.attemptId}`);
  return value;
}

function seedRunning(
  ledger: BackgroundTaskLedgerV2,
  taskId: string,
  handoff?: PersistedHandoffBinding,
  silent = false,
): Key {
  const key = ledger.create({ taskId, attemptId: 'first-attempt', query: QUERY, source: 'early_rule', silent });
  ledger.start(key.taskId, key.attemptId);
  if (handoff !== undefined) ledger.bindHandoff(key.taskId, key.attemptId, handoff);
  return key;
}

/**
 * v2：`recordResult` 对非静默任务在同一批写里生成 `announce.enqueued`。
 * 静默任务只落执行结果，播报 Outbox 里没有它的条目。
 */
function finish(
  ledger: BackgroundTaskLedgerV2,
  key: Key,
  summary: string,
): PersistedAnnouncement | undefined {
  const task = ledger.get(key.taskId);
  assert.ok(task);
  const recorded = ledger.recordResult(key.taskId, key.attemptId, {
    attemptId: key.attemptId, status: 'completed', summary,
  });
  if (recorded.outcome !== 'recorded') assert.fail('fixture 结果不应被暂存');
  if (task.silent) {
    assert.equal(recorded.announcement, undefined, '静默结果不得进入播报 Outbox');
    return undefined;
  }
  const announcement = recorded.announcement;
  assert.ok(announcement, '非静默结果必须与待播条目同批落账');
  assert.equal(announcement.status, 'pending');
  assert.deepEqual(announcement.sourceRefs, [key]);
  assert.equal(announcement.payload.speech, summary);
  return announcement;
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

function announcementFor(
  ledger: BackgroundTaskLedgerV2,
  key: Key,
): PersistedAnnouncement | undefined {
  return ledger.outbox.listAll().find((announcement) =>
    announcement.sourceRefs.some((ref) => ref.taskId === key.taskId && ref.attemptId === key.attemptId));
}

function itemFor(announcement: PersistedAnnouncement): AnnounceItem {
  const first = announcement.sourceRefs[0];
  return {
    speech: announcement.payload.speech,
    announceId: announcement.announceId,
    sourceRefs: announcement.sourceRefs,
    ...(first === undefined ? {} : { taskId: first.taskId, attemptId: first.attemptId }),
    ...(announcement.payload.query === undefined ? {} : { query: announcement.payload.query }),
    ...(announcement.payload.verbatim === undefined ? {} : { verbatim: true }),
    ...(announcement.payload.needsConfirm === undefined
      ? {}
      : { needsConfirm: announcement.payload.needsConfirm }),
  };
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
      const binding = active.binding;
      assert.ok(binding, 'handoff 必须落在 attempt.binding 下');
      assert.equal(active.state, 'running');
      assert.equal(binding.delegated, true);
      assert.equal(binding.kind, reply.asyncKind);
      assert.equal(binding.asyncTargetId, reply.asyncTargetId);
      if (reply.asyncKind === 'continuable_subagent') {
        assert.deepEqual([binding.childId, binding.parentSessionId, binding.dshSessionId], [CHILD, PARENT, PARENT]);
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
  interface Spoken {
    readonly speech: string;
    readonly emotion: string | undefined;
    readonly identity: readonly (string | undefined)[];
    readonly events: readonly string[];
    readonly pending: string | undefined;
    readonly ref: AttemptRef | undefined;
  }
  const spoken: Spoken[] = [];
  const setAnnouncer = pipeline.agent.setAnnouncer;
  assert.ok(setAnnouncer);
  setAnnouncer.call(pipeline.agent, (speech, emotion, meta) => {
    const announceId = meta?.announceId;
    spoken.push({
      speech,
      emotion,
      identity: identity(meta),
      events: f.events().slice(-2).map((entry) => entry.type),
      pending: announceId === undefined ? undefined : f.ledger.outbox.get(announceId)?.status,
      ref: meta?.sourceRefs?.[0],
    });
  });
  const before = f.bytes();
  host.emit(online, '缺少独立宿主目标');
  host.emit(online, '宿主目标不符', JOB);
  host.emit(online, '信封 child 不符', CHILD, 'other-child');
  host.emit({ ...online, attemptId: 'foreign-attempt' }, '尝试不符', CHILD);
  await nextTurn();
  assert.equal(spoken.length, 0);
  assert.equal(f.bytes(), before);
  assert.deepEqual(f.ledger.outbox.listAll(), []);

  host.emit(online, '在线结果', CHILD);
  host.emit(online, '重复结果', CHILD);
  await nextTurn();
  assert.equal(spoken.length, 1);
  const onlineSpoken = spoken[0];
  assert.ok(onlineSpoken);
  assert.deepEqual(onlineSpoken.identity.slice(0, 2), [online.taskId, online.attemptId]);
  assert.ok(onlineSpoken.identity[2], '播报出口必须拿到独立 announceId');
  assert.deepEqual(onlineSpoken.events, ['attempt.result', 'announce.enqueued']);
  assert.equal(onlineSpoken.pending, 'pending');
  assert.deepEqual(onlineSpoken.ref, online);
  assert.equal(onlineSpoken.speech, '在线结果');
  assert.equal(onlineSpoken.emotion, 'happy');
  assert.equal(f.ledger.outbox.listAll().length, 1);

  setAnnouncer.call(pipeline.agent, null);
  host.emit(offline, '离线目标不符', JOB);
  host.emit(deferred, '取消待决暂存', CHILD);
  await nextTurn();
  assert.equal(f.ledger.outbox.listAll().length, 1, '被拒/暂存结果不得入队');
  assert.equal(attempt(f.ledger, deferred).deferredResult?.summary, '取消待决暂存');

  host.emit(offline, '离线结果', CHILD);
  host.emit(offline, '重复离线结果', CHILD);
  await nextTurn();
  assert.equal(f.ledger.outbox.listAll().length, 2);
  const offlineAnnouncement = announcementFor(f.ledger, offline);
  assert.ok(offlineAnnouncement);
  assert.equal(offlineAnnouncement.status, 'pending');
  assert.deepEqual(offlineAnnouncement.sourceRefs, [offline]);
  assert.equal(offlineAnnouncement.payload.speech, '离线结果');
  assert.equal(offlineAnnouncement.payload.emotion, 'happy');
  assert.equal(attempt(f.ledger, offline).result?.summary, '离线结果');
  assert.deepEqual(f.events().slice(-2).map((entry) => entry.type), ['attempt.result', 'announce.enqueued']);
});

test('S17.4 Cascade 用 Outbox 恢复条目的 announceId 结算播完、打断和清空，失败仍待播', async (t) => {
  const f = await fixture(t);
  const labels = ['spoken', 'interrupted', 'partial', 'dropped', 'failed', 'already-settled', 'silent'] as const;
  const keys = labels.map((label) => seedRunning(f.ledger, label, undefined, label === 'silent'));
  const announcements = new Map<string, PersistedAnnouncement>();
  for (const key of keys) {
    const announcement = finish(f.ledger, key, key.taskId);
    if (announcement !== undefined) announcements.set(key.taskId, announcement);
  }
  assert.equal(announcements.size, 6);
  // v2：待播状态与执行结果同一条 WAL；重开账本直接回放，不再跨文件搬运。
  const pending = f.ledger.outbox.listPending();
  assert.equal(pending.length, 6);
  assert.deepEqual(pending.map((entry) => entry.status), Array.from({ length: 6 }, () => 'pending'));
  assert.deepEqual(pending.map((entry) => entry.sourceRefs[0]?.taskId).sort(),
    ['already-settled', 'dropped', 'failed', 'interrupted', 'partial', 'spoken']);

  const key = (taskId: string): Key => {
    const found = keys.find((entry) => entry.taskId === taskId);
    assert.ok(found, `缺少 key ${taskId}`);
    return found;
  };
  const item = (taskId: string): AnnounceItem => {
    const announcement = announcements.get(taskId);
    assert.ok(announcement, `缺少待播条目 ${taskId}`);
    return itemFor(announcement);
  };

  const pipeline = f.streamingFrom('cascade-fast', scriptedDsh());
  const {
    shouldSkipAnnounce, onFallbackAnnounceSpoken, onAnnounceDropped, onAnnounceFailed, onAnnounceOutcome,
  } = pipeline;
  assert.equal(typeof shouldSkipAnnounce, 'function');
  assert.ok(shouldSkipAnnounce && onFallbackAnnounceSpoken && onAnnounceDropped && onAnnounceFailed);
  assert.ok(onAnnounceOutcome, '带账本的级联装配必须暴露统一结算口');
  assert.deepEqual(pending.map((entry) => item(entry.sourceRefs[0]?.taskId ?? '')).map(shouldSkipAnnounce),
    pending.map(() => false));

  const stale = key('already-settled');
  const staleAnnouncement = announcements.get(stale.taskId);
  assert.ok(staleAnnouncement);
  f.ledger.outbox.recordAttempt(staleAnnouncement.announceId, { kind: 'spoken' });
  assert.equal(shouldSkipAnnounce(item(stale.taskId)), true, '应读 Outbox 后来发生的结算');

  const silent = key('silent');
  assert.equal(announcements.has(silent.taskId), false);
  assert.equal(f.ledger.outbox.listAll()
    .some((entry) => entry.sourceRefs.some((ref) => ref.taskId === silent.taskId)), false,
  '静默任务根本不生成播报条目');

  const before = f.events().length;
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(item('spoken'), false));
  // v2 早段打断仍保持 pending（下一安静窗自动重播），但必须留下 attempt 记录。
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(item('interrupted'), true));
  assert.doesNotThrow(() => onAnnounceDropped(item('dropped')));
  assert.doesNotThrow(() => onAnnounceFailed(item('failed'), new Error('fixture playback failure')));
  assert.doesNotThrow(() => onAnnounceOutcome(item('partial'), {
    kind: 'interrupted', progress: 'substantial',
  }));
  const appended = f.events().slice(before);
  assert.deepEqual(appended.map(({ type, taskId, attemptId }) => [type, taskId, attemptId]), [
    ['announce.attempted', 'spoken', 'first-attempt'],
    ['announce.attempted', 'interrupted', 'first-attempt'],
    ['announce.attempted', 'dropped', 'first-attempt'],
    ['announce.attempted', 'partial', 'first-attempt'],
  ]);
  assert.deepEqual(appended.map((entry) => {
    const payload = entry.payload as { readonly outcome?: { readonly kind?: string } };
    return payload.outcome?.kind;
  }), ['spoken', 'interrupted', 'dismissed', 'interrupted']);

  const statusOf = (taskId: string): string | undefined => {
    const announcement = announcements.get(taskId);
    assert.ok(announcement);
    return f.ledger.outbox.get(announcement.announceId)?.status;
  };
  assert.deepEqual([
    statusOf('spoken'), statusOf('interrupted'), statusOf('partial'), statusOf('dropped'),
    statusOf('failed'), statusOf('already-settled'),
  ], ['delivered', 'pending', 'partially_delivered', 'dismissed', 'pending', 'delivered']);
  const interrupted = announcements.get('interrupted');
  assert.ok(interrupted);
  assert.equal(f.ledger.outbox.get(interrupted.announceId)?.earlyInterruptCount, 1);
  assert.deepEqual(['spoken', 'interrupted', 'partial', 'dropped', 'failed', 'already-settled']
    .map((taskId) => shouldSkipAnnounce(item(taskId))), [true, false, true, true, false, true]);
  assert.deepEqual(f.ledger.outbox.listPending()
    .map((entry) => entry.sourceRefs[0]?.taskId).sort(), ['failed', 'interrupted']);

  // 真正的跨重启恢复：不搬运文件，重开同一本账本后 announceId 与状态原样回放。
  const beforeRestart = f.ledger.outbox.listAll()
    .map((entry) => [entry.announceId, entry.status]);
  f.ledger.close();
  const reopened = FileBackgroundTaskLedgerV2.open({ file: f.file, processEpoch: 'reopen-epoch' });
  try {
    assert.deepEqual(reopened.outbox.listAll().map((entry) => [entry.announceId, entry.status]),
      beforeRestart);
    assert.deepEqual(reopened.outbox.listPending()
      .map((entry) => entry.sourceRefs[0]?.taskId).sort(), ['failed', 'interrupted']);
  } finally {
    reopened.close();
  }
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
    ...running, childId: CHILD, targetId: CHILD,
  }));
  await nextTurn();
  assert.deepEqual(heard, []);
  assert.deepEqual(host.cancels, []);
  assert.equal(f.bytes(), before, '关停与迟到回调不能追加取消、终态或投递事件');
  assert.equal(attempt(f.ledger, running).state, 'running');
  const recovered = attempt(f.ledger, pending);
  assert.deepEqual([recovered.state, recovered.cancelRequested, recovered.deferredResult?.summary],
    ['unknown', true, '保留暂存结果']);
  assert.deepEqual(f.ledger.outbox.listAll(), []);
});

test('S18.1 Live 默认创建内存账本开放重试，Cascade 无账本时不开放重试', async (t) => {
  const f = await fixture(t);
  const queued = f.ledger.create({ taskId: 'queued', query: QUERY, source: 'early_rule', silent: false });
  const running = seedRunning(f.ledger, 'running', CHILD_HANDOFF);
  const cancelling = seedRunning(f.ledger, 'cancelling', CHILD_HANDOFF);
  assert.equal(f.ledger.requestCancel(cancelling.taskId, cancelling.attemptId, 'fixture cancel'), true);
  f.ledger.markUnknown(cancelling.taskId, cancelling.attemptId, 'fixture process lost');
  const before = f.bytes();

  const liveWithoutInjectedLedger = f.streamingFrom('live', scriptedDsh(), false);
  assert.equal(typeof retryCapability(liveWithoutInjectedLedger.agent), 'function');
  assert.equal((await retry(liveWithoutInjectedLedger.agent, 'missing')).outcome, 'rejected');
  for (const mode of CASCADE_MODES) {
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
  if (result.outcome !== 'continuing') assert.fail(`期望 continuing，实际 ${result.outcome}`);
  assert.equal(result.taskId, old.taskId);
  assert.notEqual(result.attemptId, old.attemptId);
  assert.deepEqual(observed, [[result.attemptId, result.attemptId, 'running', [
    ['attempt.retry_started', result.attemptId], ['attempt.started', result.attemptId],
  ]]]);
  const event = f.events()[before];
  assert.ok(event);
  assert.equal(event.type, 'attempt.retry_started');
  const payload = event.payload as { readonly reason?: string };
  assert.equal(payload.reason, reason);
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
      // S9.1：每个场景独立 child，避免上一轮 accepted 留下的 running attempt
      // 以 Per-Child Single-Flight 合理拦截下一轮续作。
      const caseChild = `${CHILD}-${mode}-${answer?.outcome ?? 'none'}`;
      const caseHandoff = {
        ...CHILD_HANDOFF, asyncTargetId: caseChild, childId: caseChild,
      } satisfies PersistedHandoffBinding;
      const caseAnswer: ContinuationResult | undefined = answer?.outcome === 'accepted'
        ? { ...answer, targetId: caseChild }
        : answer;
      const old = seedRunning(f.ledger, `${mode}-${answer?.outcome ?? 'no-capability'}`, caseHandoff);
      f.ledger.markUnknown(old.taskId, old.attemptId, 'fixture process lost');
      assert.equal(f.ledger.canContinue(old.taskId), true);
      const before = f.events().length;
      const host = scriptedDsh(undefined, caseAnswer === undefined ? undefined : async () => caseAnswer);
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
        childId: caseChild, parentSessionId: PARENT, query: QUERY, reason: 'user_retry',
      }]);
      const lifecycleTypes = new Set([
        'attempt.retry_started', 'attempt.started', 'attempt.handoff',
        'attempt.result', 'attempt.unknown',
      ]);
      assert.deepEqual(f.events().slice(before)
        .filter((entry) => lifecycleTypes.has(entry.type))
        .map((entry) => [entry.type, entry.attemptId]),
      ['attempt.retry_started', 'attempt.started', finalEvent].map((type) => [type, fresh]));
      const active = attempt(f.ledger, { taskId: old.taskId, attemptId: fresh });
      const binding = active.binding;
      assert.ok(binding, '重试必须复制宿主 handoff descriptor');
      assert.deepEqual(
        [binding.kind, binding.asyncTargetId, binding.childId, binding.parentSessionId, binding.dshSessionId],
        ['continuable_subagent', caseChild, caseChild, PARENT, PARENT],
      );
      const announcement = announcementFor(f.ledger, { taskId: old.taskId, attemptId: fresh });
      if (expected === 'continuing') {
        assert.deepEqual([active.state, binding.delegated, active.result], ['running', true, undefined]);
        assert.equal(announcement, undefined);
      } else if (expected === 'rejected') {
        assert.deepEqual([active.state, active.result?.status, active.result?.attemptId],
          ['failed', 'failed', fresh]);
        assert.ok(announcement, '续作被拒必须原子入队一条待播条目');
        assert.equal(announcement.status, 'pending');
        assert.deepEqual(announcement.sourceRefs, [{ taskId: old.taskId, attemptId: fresh }]);
      } else {
        assert.deepEqual([active.state, binding.delegated, active.result],
          ['unknown', false, undefined]);
        assert.equal(announcement, undefined);
      }
    }
  }
});

test('S18.4 非续作任务用原查询与新 attempt 派发，回调沿用新的 announceId', async (t) => {
  const f = await fixture(t);
  const jobHandoff = { kind: 'job', asyncTargetId: JOB, delegated: true } satisfies PersistedHandoffBinding;
  const cases: ReadonlyArray<{ mode: Mode; label: string; handoff?: PersistedHandoffBinding }> = [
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
    const atHost: LedgerV2Event[][] = [];
    const host = scriptedDsh(async () => { atHost.push(f.events().slice(before)); return JOB_REPLY; },
      async () => ({ outcome: 'accepted', targetId: CHILD }));
    const pipeline = f.streamingFrom(mode, host);
    const result = await retry(pipeline.agent, old.taskId, 'fixture new execution');
    await nextTurn();
    if (result.outcome !== 'dispatched') assert.fail(`期望 dispatched，实际 ${result.outcome}`);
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
    const announcement = announcementFor(f.ledger, fresh);
    assert.ok(announcement);
    assert.equal(announcement.status, 'pending');
    assert.equal(announcement.payload.speech, '重新执行的结果');
    assert.equal(attempt(f.ledger, fresh).result?.summary, '重新执行的结果');
  }
});

test('S18.5 同 child 的被替代回调无效，历史 pending 与新结果可独立补播', async (t) => {
  const f = await fixture(t);
  const historical = seedRunning(f.ledger, 'history', CHILD_HANDOFF);
  const historicalAnnouncement = finish(f.ledger, historical, '历史待播结果');
  assert.ok(historicalAnnouncement);
  const superseded = f.ledger.retry(historical.taskId, 'fixture previous retry');
  f.ledger.start(superseded.taskId, superseded.attemptId);
  f.ledger.bindHandoff(superseded.taskId, superseded.attemptId, CHILD_HANDOFF);
  f.ledger.markUnknown(superseded.taskId, superseded.attemptId, 'fixture process lost');
  assert.deepEqual(f.ledger.outbox.listPending().map((entry) => entry.announceId),
    [historicalAnnouncement.announceId]);
  // 续作 accepted 才会把新 attempt 的 `binding.delegated` 确认为 true；
  // 只有已确认的 handoff 才接受真实回调（未确认的副本只留给早到暂存）。
  const host = scriptedDsh(undefined, async () => ({ outcome: 'accepted', targetId: CHILD }));
  const pipeline = f.streamingFrom('cascade', host);
  const result = await retry(pipeline.agent, historical.taskId);
  if (result.outcome !== 'continuing') assert.fail(`期望 continuing，实际 ${result.outcome}`);
  const fresh = { taskId: result.taskId, attemptId: result.attemptId };
  assert.equal(attempt(f.ledger, fresh).state, 'running');
  assert.equal(attempt(f.ledger, fresh).binding?.delegated, true);
  const before = f.bytes();
  host.emit(superseded, '旧 attempt 的迟到结果', CHILD);
  await nextTurn();
  assert.equal(f.bytes(), before);
  assert.equal(attempt(f.ledger, superseded).result, undefined);
  assert.equal(attempt(f.ledger, fresh).state, 'running');
  assert.deepEqual(f.ledger.outbox.listPending().map((entry) => entry.announceId),
    [historicalAnnouncement.announceId]);

  host.emit(fresh, '新 attempt 的结果', CHILD);
  await nextTurn();
  const entries = f.ledger.outbox.listPending();
  assert.deepEqual(entries.map((entry) => [
    entry.sourceRefs[0]?.attemptId, entry.payload.speech,
  ]), [
    [historical.attemptId, '历史待播结果'], [fresh.attemptId, '新 attempt 的结果'],
  ]);
  const [oldEntry, newEntry] = entries;
  const { shouldSkipAnnounce, onFallbackAnnounceSpoken } = pipeline;
  assert.ok(oldEntry && newEntry && shouldSkipAnnounce && onFallbackAnnounceSpoken);
  const oldItem = itemFor(oldEntry);
  const newItem = itemFor(newEntry);
  assert.equal(shouldSkipAnnounce(oldItem), false);
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(oldItem, false));
  assert.equal(shouldSkipAnnounce(oldItem), true);
  assert.equal(shouldSkipAnnounce(newItem), false);
  assert.equal(f.ledger.outbox.get(historicalAnnouncement.announceId)?.status, 'delivered');
  assert.equal(f.ledger.outbox.get(newEntry.announceId)?.status, 'pending');
  assert.doesNotThrow(() => onFallbackAnnounceSpoken(newItem, false));
  assert.equal(f.ledger.outbox.get(newEntry.announceId)?.status, 'delivered');
});

// 覆盖矩阵（v2：执行身份 AttemptRef + 播报身份 announceId/sourceRefs）
// S17.1 / R2-H1 → Cascade 在交给 dsh 前给每个用户轮传入信封身份，legacy 注记原样传递
// S17.2 / R2-H1 → Cascade 只持久化有宿主证据的异步移交，handoff 落在 attempt.binding
// S17.3 / R2-H1 → Cascade 先严格验回调身份并写结果，再在线播报或离线幂等入队
// S17.4 / R2-H1 → Cascade 用 Outbox 恢复条目的 announceId 结算播完、打断和清空，失败仍待播
// S17.5 / R2-H1 → Cascade dispose 保留执行与取消待确认状态，并吸收迟到回调
// S18.1 / R2-H2 → Live 与 Cascade 只在有账本时开放重试，并拒绝非法前置状态
// S18.2 / R2-H2 → 先持久化 retry 与 start，再让宿主看到新的活动尝试
// S18.3 / R2-H2 → 可续作任务按宿主的 accepted、rejected、unknown 或缺失能力收口
// S18.4 / R2-H2 → 非续作任务用原查询与新 attempt 派发，回调沿用新的 announceId
// S18.5 / R2-H2 → 同 child 的被替代回调无效，历史 pending 与新结果可独立补播
