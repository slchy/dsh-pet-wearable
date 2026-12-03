/**
 * Live / Cascade 账本接线与恢复（Slice 2 永久回归）。
 *
 * 本文件锁定 v2 唯一真相：
 * - 持久化只走 `FileBackgroundTaskLedgerV2`，默认单文件、严格 schema 2；
 * - handoff 字段在 `PersistedAttemptV2.binding` 下，没有 `deliveryId`；
 * - 播报是 Outbox 里独立的 `announceId` + `sourceRefs`；结果与
 *   `announce.enqueued` 在 `recordResult` 同一批 WAL 里提交；
 * - `BackgroundTaskBus` / `LiveOrchestrator` / `CascadeLedgerBridge` /
 *   `assembleStreamingAgent` 只接受 `ledger`（及可选共享 `outbox`），
 *   不再接受 `announceStore`；重连补播直接读 `outbox.listPending()`，
 *   不再 `claim()` / `commit()` / `recoverPendingAnnouncements()`。
 *
 * 这里的核心业务回归：账本先于 observers、状态机取消/拒绝顺序、
 * 跨进程恢复只收 unknown、pending 播报跨重启仍是同一 `announceId`。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { VoiceAgent } from '../src/agent.ts';
import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
  type PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import { AnnounceScheduler } from '../src/app/announce-scheduler.ts';
import type { AnnounceItem } from '../src/app/dialog.ts';
import {
  BackgroundTaskBus,
  type BackgroundTaskBusOptions,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
  type CreateTaskV2Input,
  type LedgerV2CommittedListener,
  type LedgerV2Event,
  type PersistedAttemptV2,
  type PersistedBackgroundTaskV2,
  type PersistedExecutionResult,
  type PersistedHandoffBinding,
  type RecordResultV2Options,
  type RecordResultV2Outcome,
  type RejectCancelV2Outcome,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import { resolveDeviceLink } from '../src/devices/index.ts';
import type { FastVoiceEngine } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { FrontedAgent } from '../src/fronted-agent.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveTaskRecord,
} from '../src/pipelines/live-session-store.ts';
import {
  cannedStt,
  silentTts,
  type AgentAnnouncer,
  type AgentAudioAnswer,
  type AgentProvider,
  type AgentReplyView,
  type AnnounceMeta,
  type BackgroundTaskReport,
} from '../src/providers.ts';
import { assembleStreamingAgent, type AssembleStreamingAgentDeps } from '../src/runtime/pipeline-assembly.ts';
import type { DshSession } from '../src/session.ts';
import type { ContinuationInput, ContinuationResult } from '../src/subagent-continuation.ts';
import type { AttemptRef } from '../src/task-identity.ts';
import type { Connection, ConnectionHandlers } from '../src/transport.ts';
import { VoiceConnection, type VoiceService, type VoiceSessionOptions } from '../src/voice-session.ts';

type TaskKey = AttemptRef;
type RunnerRequest = Parameters<BackgroundTaskRunner['execute']>[0];
type RunnerResult = Awaited<ReturnType<BackgroundTaskRunner['execute']>>
  & Pick<AgentReplyView, 'asyncChildId' | 'asyncParentSessionId' | 'asyncKind'>;
type DeliveryItem = AnnounceItem;

const QUERY = '帮我查一下明天北京天气';
const CHILD = 'fixture-child';
const PARENT = 'fixture-parent';
const CHILD_HANDOFF = {
  kind: 'continuable_subagent',
  asyncTargetId: CHILD,
  childId: CHILD,
  parentSessionId: PARENT,
  dshSessionId: PARENT,
  delegated: true,
} satisfies PersistedHandoffBinding;
const PRIMARY = { taskId: 'ledger-task', attemptId: 'ledger-first' };
const SECOND = { taskId: PRIMARY.taskId, attemptId: 'ledger-second' };
const EMPTY_REPLY = { text: '', speech: '' };

/** 只在测试里给人看的 `task:attempt` 标签；它不是账本字段。 */
function label(key: TaskKey): string {
  return `${key.taskId}:${key.attemptId}`;
}

/** 1:N 播报测试里预先约定的 announceId；生产由 Outbox 随机生成。 */
function announceIdOf(key: TaskKey): string {
  return `fixture-announce:${key.taskId}:${key.attemptId}`;
}

function identity(value: {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly announceId?: string;
}) {
  return [value.taskId, value.attemptId, value.announceId];
}

function envelope(key: TaskKey, body: string, childId = CHILD): string {
  return `【TASK_RESULT】\ntaskId=${key.taskId}\nattemptId=${key.attemptId}\nchildId=${childId}\nbody=${body}`;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'task-ledger-wiring-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function ledgerRuntime() {
  const module = await import('../src/background-task-ledger-v2.ts');
  assert.equal(typeof module.FileBackgroundTaskLedgerV2, 'function', 'FileBackgroundTaskLedgerV2 缺少运行时导出');
  assert.equal(typeof module.FileBackgroundTaskLedgerV2.open, 'function', 'FileBackgroundTaskLedgerV2.open 缺少运行时导出');
  return module;
}

function ledgerEvents(file: string): LedgerV2Event[] {
  return readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerV2Event);
}

function current(ledger: BackgroundTaskLedgerV2, key: TaskKey): PersistedAttemptV2 {
  const task = ledger.get(key.taskId);
  assert.ok(task);
  const attempt = task.attempts.find((entry) => entry.attemptId === key.attemptId);
  assert.ok(attempt);
  return attempt;
}

function announcementsFor(
  ledger: BackgroundTaskLedgerV2,
  key: TaskKey,
): readonly PersistedAnnouncement[] {
  return ledger.outbox.listAll().filter((announcement) =>
    announcement.sourceRefs.some((ref) => ref.taskId === key.taskId && ref.attemptId === key.attemptId));
}

/**
 * 内存 v2 账本端口：只实现总线/编排器用到的语义。
 *
 * 与真账本一致：create 落 queued；start 落 running；bindHandoff 写 binding；
 * recordResult 在同一返回里给出 `announcement`（非静默任务）；rejectCancel
 * 回收暂存结果并生成待播条目。测试通过 overrides 观察调用顺序。
 */
function ledgerPort(overrides: Partial<BackgroundTaskLedgerV2>): BackgroundTaskLedgerV2 {
  function unused(..._args: unknown[]): never { throw new Error('unexpected ledger operation'); }
  const tasks = new Map<string, PersistedBackgroundTaskV2>();
  const outbox = new InMemoryAnnouncementOutbox();
  function find(taskId: string, attemptId: string) {
    const task = tasks.get(taskId);
    const attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
    if (task === undefined || attempt === undefined) throw new Error('fixture attempt missing');
    return { task, attempt };
  }
  function patch(taskId: string, attemptId: string, fields: Partial<PersistedAttemptV2>): void {
    const task = tasks.get(taskId);
    if (task === undefined) return;
    tasks.set(taskId, {
      ...task,
      updatedAtMs: task.updatedAtMs + 1,
      attempts: task.attempts.map((attempt) =>
        attempt.attemptId === attemptId ? { ...attempt, ...fields } : attempt),
    });
  }
  function announce(
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
  ): PersistedAnnouncement | undefined {
    const { task } = find(taskId, attemptId);
    if (task.silent) return undefined;
    return outbox.enqueue({
      sourceRefs: [{ taskId, attemptId }],
      payload: {
        speech: result.speech ?? result.summary,
        summary: result.summary,
        ...(result.verbatim === undefined ? {} : { verbatim: result.verbatim }),
        ...(result.emotion === undefined ? {} : { emotion: result.emotion }),
        ...(result.query === undefined ? {} : { query: result.query }),
        ...(result.needsConfirm === undefined ? {} : { needsConfirm: result.needsConfirm }),
      },
    });
  }
  function settle(
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
  ): PersistedAnnouncement | undefined {
    const announcement = announce(taskId, attemptId, result);
    patch(taskId, attemptId, {
      state: result.status, cancelRequested: false, deferredResult: undefined, result,
    });
    return announcement;
  }
  function defaultCreate(_input: CreateTaskV2Input): AttemptRef {
    const index = tasks.size + 1;
    return { taskId: `fixture-task-${index}`, attemptId: `fixture-attempt-${index}` };
  }
  const listeners = new Set<LedgerV2CommittedListener>();
  let seq = 1;
  function emitCommitted(event: LedgerV2Event): void {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener([event]); } catch { /* isolate */ }
    }
  }

  return {
    file: 'fixture-ledger.jsonl',
    processEpoch: 'fixture-process',
    get ledgerSeq() { return seq; },
    outbox,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    create(input) {
      const key = (overrides.create ?? defaultCreate)(input);
      tasks.set(key.taskId, {
        taskId: key.taskId,
        activeAttemptId: key.attemptId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        createdAtMs: 0,
        updatedAtMs: 0,
        attempts: [{ attemptId: key.attemptId, state: 'queued', processEpoch: 'fixture-process' }],
      });
      return key;
    },
    start(taskId, attemptId) {
      (overrides.start ?? ((_taskId: string, _attemptId: string) => {}))(taskId, attemptId);
      patch(taskId, attemptId, { state: 'running' });
    },
    bindHandoff(taskId, attemptId, handoff) {
      (overrides.bindHandoff ?? ((
        _taskId: string,
        _attemptId: string,
        _handoff: PersistedHandoffBinding,
      ) => {}))(taskId, attemptId, handoff);
      patch(taskId, attemptId, { binding: handoff });
    },
    recordResult(
      taskId: string,
      attemptId: string,
      result: PersistedExecutionResult,
      options?: RecordResultV2Options,
    ): RecordResultV2Outcome {
      const outcome = (overrides.recordResult ?? ((
        _taskId: string,
        _attemptId: string,
        _result: PersistedExecutionResult,
      ): RecordResultV2Outcome => ({ outcome: 'recorded' })))(taskId, attemptId, result);
      if (outcome.outcome === 'deferred') {
        patch(taskId, attemptId, { deferredResult: result });
        return outcome;
      }
      patch(taskId, attemptId, {
        state: result.status, cancelRequested: false, deferredResult: undefined, result,
      });
      if (options?.enqueue === false) return { outcome: 'recorded' };
      const announcement = outcome.announcement ?? announce(taskId, attemptId, result);
      return announcement === undefined ? { outcome: 'recorded' } : { outcome: 'recorded', announcement };
    },
    markUnknown(taskId, attemptId, reason, options) {
      (overrides.markUnknown ?? ((_taskId: string, _attemptId: string, _reason: string) => {}))(
        taskId,
        attemptId,
        reason,
        options,
      );
      patch(taskId, attemptId, { state: 'unknown' });
      const eventSeq = seq;
      seq += 1;
      emitCommitted({
        schema: 2,
        ledgerSeq: eventSeq,
        type: 'attempt.unknown',
        taskId,
        attemptId,
        processEpoch: 'fixture-process',
        payload: { reason, atMs: 0 },
      });
    },
    requestCancel(taskId, attemptId, reason) {
      const accepted = (overrides.requestCancel ?? ((
        id: string,
        attemptIdValue: string,
        _reason: string,
      ) => {
        const { attempt } = find(id, attemptIdValue);
        return attempt.state === 'queued' || attempt.state === 'running' || attempt.state === 'unknown';
      }))(taskId, attemptId, reason);
      if (accepted) patch(taskId, attemptId, { cancelRequested: true });
      return accepted;
    },
    confirmCancelled(taskId, attemptId, reason) {
      (overrides.confirmCancelled ?? ((_taskId: string, _attemptId: string, _reason?: string) => {}))(
        taskId,
        attemptId,
        reason,
      );
      patch(taskId, attemptId, { state: 'cancelled', cancelRequested: false });
      const eventSeq = seq;
      seq += 1;
      emitCommitted({
        schema: 2,
        ledgerSeq: eventSeq,
        type: 'attempt.cancelled',
        taskId,
        attemptId,
        processEpoch: 'fixture-process',
        payload: { atMs: 0, ...(reason === undefined ? {} : { reason }) },
      });
    },
    rejectCancel(taskId, attemptId): RejectCancelV2Outcome {
      const { attempt } = find(taskId, attemptId);
      if (attempt.cancelRequested !== true) throw new Error('fixture cancel was not requested');
      const deferred = attempt.deferredResult;
      if (deferred === undefined) {
        patch(taskId, attemptId, { cancelRequested: false });
        return { outcome: 'rejected' };
      }
      const announcement = announce(taskId, attemptId, deferred);
      patch(taskId, attemptId, {
        state: deferred.status, result: deferred, deferredResult: undefined, cancelRequested: false,
      });
      return {
        outcome: 'rejected',
        result: deferred,
        ...(announcement === undefined ? {} : { announcement }),
      };
    },
    get: (taskId) => tasks.get(taskId),
    list: () => [...tasks.values()],
    canContinue: () => false,
    markRecoveredUnknown: overrides.markRecoveredUnknown
      ?? ((_processEpoch?: string, _atMs?: number): never => unused()),
    retry: overrides.retry
      ?? ((_taskId: string, _reason: string, _atMs?: number): never => unused()),
    prune: overrides.prune
      ?? ((_taskId: string, _reason?: string, _atMs?: number): never => unused()),
    close() {},
  };
}

function makeBus(t: TestContext, options: BackgroundTaskBusOptions): BackgroundTaskBus {
  const bus = new BackgroundTaskBus(options);
  t.after(async () => { bus.dispose(); await nextTurn(); });
  return bus;
}

function makeHost(reply: AgentProvider['reply'] = async () => EMPTY_REPLY) {
  let announcer: AgentAnnouncer | null = null;
  let reporter: ((report: BackgroundTaskReport) => void) | null = null;
  const calls: string[] = [];
  const agent = {
    name: 'fake-dsh',
    sessionId: PARENT,
    reply: (...args: Parameters<AgentProvider['reply']>) => {
      calls.push('reply');
      return reply(...args);
    },
    setAnnouncer: (cb: AgentAnnouncer | null) => { announcer = cb; },
    setTaskReporter: (cb: ((report: BackgroundTaskReport) => void) | null) => { reporter = cb; },
    async continueSubagent(_input: ContinuationInput): Promise<ContinuationResult> {
      calls.push('continueSubagent');
      return { outcome: 'unknown' };
    },
  } satisfies AgentProvider;
  return {
    agent, calls,
    get announcer() { return announcer; },
    get reporter() { return reporter; },
    emit(speech: string, emotion?: string, meta?: AnnounceMeta) {
      assert.ok(announcer, '宿主应已装好播报出口');
      announcer(speech, emotion, meta);
    },
  };
}

function audioAnswer(text = '', delegate = false): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    ...(delegate ? { delegateReason: () => 'task' as const, delegateText: () => QUERY } : {}),
    chunks: (async function* () { if (text !== '') yield Buffer.from([1, 2]); })(),
  };
}

function liveLane(snapshots: string[] = []): LiveAudioLane {
  return {
    willServe: () => true,
    claim: () => audioAnswer('', true),
    canSpeakBackground: () => true,
    enqueueSpeech: () => audioAnswer('收到'),
    updateDynamicContext: (snapshot) => { snapshots.push(snapshot); },
    discard: () => {},
  };
}

async function dispatchLive(engine: FastVoiceEngine | undefined, no = 1): Promise<void> {
  assert.ok(engine);
  const signal = new AbortController().signal;
  for await (const _event of engine.respond({
    text: QUERY, no: asTurnNo(no), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false,
  }, signal)) {
    // Drain the foreground answer. The background worker has its own execution slot.
  }
  await nextTurn();
}

function assembleLive(agent: AgentProvider, ledger: BackgroundTaskLedgerV2, outbox?: AnnouncementOutbox) {
  const options: AssembleStreamingAgentDeps = {
    plan: {
      mode: 'live', explicit: true, useOmniPlayback: true, useOmniProbeOnly: false,
      useCascadeFastLane: false, cascadeKey: '', notes: [],
    },
    env: { LIVE_API_KEY: 'fixture-key' },
    dshAgent: agent,
    tts: silentTts(24_000),
    activity: { last: 0, inflight: 0 },
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    refineAsr: null,
    log: () => {},
    ...(outbox === undefined ? {} : { outbox }),
    ledger,
  };
  return assembleStreamingAgent(options);
}

test('bus writes create/start/result before their observers and keeps one execution identity', async (t) => {
  const trace: unknown[] = [];
  const ledger = ledgerPort({
    create(input) {
      trace.push(['create', input.query, input.source, input.silent]);
      return PRIMARY;
    },
    start(taskId, attemptId) { trace.push(['start', taskId, attemptId]); },
    recordResult(taskId, attemptId, result) {
      trace.push(['result', taskId, attemptId, result.attemptId, result.status, result.summary]);
      return { outcome: 'recorded' };
    },
  });
  const bus = makeBus(t, {
    ledger,
    runner: {
      async execute(req: RunnerRequest) {
        trace.push(['runner', req.taskId, req.attemptId, req.query]);
        return { text: '[开心]核对清楚了' };
      },
    },
    onLifecycle(ev: BackgroundTaskLifecycleEvent) {
      trace.push([ev.type, ev.taskId, ev.attemptId]);
      if (ev.type === 'completed' && ev.report !== undefined) {
        trace.push(['lifecycle-report', ...identity(ev.report), ev.report.emotion]);
      }
    },
    onReport: (report) => { trace.push(['report', ...identity(report), report.summary]); },
  });
  const handle = bus.dispatch({ query: QUERY, source: 'early_rule', turnNo: 9 });
  const duplicate = bus.dispatch({ query: QUERY, source: 'early_rule', turnNo: 9 });
  assert.equal(handle.state(), 'queued');
  assert.equal(duplicate.deduplicated, true);
  await nextTurn();
  assert.equal(handle.state(), 'completed');
  const announcement = ledger.outbox.listAll()[0];
  assert.ok(announcement, '非静默结果必须生成待播条目');
  assert.deepEqual(trace, [
    ['create', QUERY, 'early_rule', false],
    ['queued', PRIMARY.taskId, PRIMARY.attemptId],
    ['start', PRIMARY.taskId, PRIMARY.attemptId],
    ['running', PRIMARY.taskId, PRIMARY.attemptId],
    ['runner', PRIMARY.taskId, PRIMARY.attemptId, QUERY],
    ['result', PRIMARY.taskId, PRIMARY.attemptId, PRIMARY.attemptId, 'completed', '核对清楚了'],
    ['completed', PRIMARY.taskId, PRIMARY.attemptId],
    ['lifecycle-report', PRIMARY.taskId, PRIMARY.attemptId, announcement.announceId, 'happy'],
    ['report', PRIMARY.taskId, PRIMARY.attemptId, announcement.announceId, '核对清楚了'],
  ]);
  assert.deepEqual([handle, duplicate].map((value) => identity(value).slice(0, 2)), [
    [PRIMARY.taskId, PRIMARY.attemptId], [PRIMARY.taskId, PRIMARY.attemptId],
  ]);
  assert.deepEqual(handle.accepted, true);
});

test('first Live dispatch gives the host an envelope and binds the handoff before routing the result', async (t) => {
  const trace: string[] = [];
  let notes = '';
  const ledger = ledgerPort({
    create() { trace.push('create'); return PRIMARY; },
    start(taskId, attemptId) { trace.push(`start:${label({ taskId, attemptId })}`); },
    bindHandoff(taskId, attemptId, handoff) {
      trace.push(`bind:${label({ taskId, attemptId })}:${handoff.kind}:${handoff.asyncTargetId}:${handoff.childId}:${handoff.parentSessionId}:${handoff.delegated}`);
    },
    recordResult(taskId, attemptId, result) {
      trace.push(`result:${label({ taskId, attemptId })}:${result.canonicalUser}`);
      return { outcome: 'recorded' };
    },
  });
  const host = makeHost(async (_query, _image, note) => {
    trace.push('host');
    notes = note ?? '';
    return {
      ...EMPTY_REPLY, asyncDispatched: true, asyncTargetId: CHILD,
      asyncChildId: CHILD, asyncParentSessionId: PARENT, asyncKind: 'continuable_subagent',
    };
  });
  const pipeline = assembleLive(host.agent, ledger);
  t.after(() => { pipeline.dispose(); host.agent.setAnnouncer(null); });
  const reports: BackgroundTaskReport[] = [];
  pipeline.agent.setTaskReporter?.((report) => { trace.push('report'); reports.push(report); });
  pipeline.agent.attachAudioLane?.(liveLane());
  await dispatchLive(pipeline.engine);
  const beforeCallback = [...trace];
  host.emit('错误 child 不应冒充结果', 'happy', {
    ...PRIMARY, childId: 'other-child', targetId: CHILD,
  });
  const afterWrongChild = reports.length;
  host.emit('[原意: 查北京明天天气]\n明天晴', 'happy', {
    ...PRIMARY, childId: CHILD, targetId: CHILD,
  });
  assert.deepEqual(beforeCallback, [
    'create', `start:${label(PRIMARY)}`, 'host',
    `bind:${label(PRIMARY)}:continuable_subagent:${CHILD}:${CHILD}:${PARENT}:true`,
  ]);
  assert.match(notes, /【TASK_RESULT】/u);
  assert.match(notes, /taskId\s*[=:：]\s*ledger-task/u);
  assert.match(notes, /attemptId\s*[=:：]\s*ledger-first/u);
  assert.match(notes, /childId\s*[=:：]/u);
  assert.match(notes, /body\s*[=:：]/u);
  assert.equal(afterWrongChild, 0);
  assert.deepEqual(trace.slice(-2), [`result:${label(PRIMARY)}:查北京明天天气`, 'report']);
  assert.equal(reports.length, 1);
  const announcement = announcementsFor(ledger, PRIMARY)[0];
  assert.ok(announcement);
  assert.deepEqual(identity(reports[0]!), [
    PRIMARY.taskId, PRIMARY.attemptId, announcement.announceId,
  ]);
  assert.deepEqual(reports[0]?.sourceRefs, [PRIMARY]);
  assert.equal(reports[0]?.summary, '明天晴');
  assert.equal(reports[0]?.emotion, 'happy');
});

test('bus cancellation requests precede each confirmation even when the aggregate is false', async (t) => {
  const trace: string[] = [];
  const requestOrderAtAbort: string[][] = [];
  const events: BackgroundTaskLifecycleEvent[] = [];
  const ids = [PRIMARY, { taskId: 'ledger-silent', attemptId: 'silent-first' }];
  const reports: BackgroundTaskReport[] = [];
  const ledger = ledgerPort({
    create() { const id = ids.shift(); assert.ok(id); return id; },
    start() {},
    requestCancel(taskId, attemptId) { trace.push(`request:${taskId}:${attemptId}`); return true; },
    confirmCancelled(taskId, attemptId) { trace.push(`confirm:${taskId}:${attemptId}`); },
  });
  const bus = makeBus(t, {
    ledger,
    runner: {
      execute: (req) => new Promise<RunnerResult>((resolve) => {
        const finish = () => {
          requestOrderAtAbort.push(trace.filter((entry) => entry.startsWith('request:')));
          resolve({ text: '取消后的迟到结果' });
        };
        if (req.signal.aborted) finish();
        else req.signal.addEventListener('abort', finish, { once: true });
      }),
    },
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { if (event.type === 'cancelled') events.push(event); },
  });
  const visible = bus.dispatch({ query: QUERY, source: 'tool_call' });
  const silent = bus.dispatch({ query: '静默记录', source: 'memory_silent' });
  await nextTurn();
  assert.equal(bus.cancelAll(), true);
  const confirmationsFromVisible = trace.filter((entry) => entry.startsWith('confirm:'));
  assert.equal(visible.state(), 'cancelled');
  assert.notEqual(silent.state(), 'cancelled');
  await nextTurn();
  assert.equal(bus.cancelAll('explicit_silent_cancel', { includeSilent: true }), false);
  const confirmationsFromBoth = trace.filter((entry) => entry.startsWith('confirm:'));
  assert.equal(silent.state(), 'cancelled');
  await nextTurn();
  assert.deepEqual(trace, [
    'request:ledger-task:ledger-first', 'confirm:ledger-task:ledger-first',
    'request:ledger-silent:silent-first', 'confirm:ledger-silent:silent-first',
  ]);
  assert.deepEqual(requestOrderAtAbort, [
    ['request:ledger-task:ledger-first'],
    ['request:ledger-task:ledger-first', 'request:ledger-silent:silent-first'],
  ]);
  assert.deepEqual(confirmationsFromVisible, ['confirm:ledger-task:ledger-first']);
  assert.deepEqual(confirmationsFromBoth, ['confirm:ledger-task:ledger-first', 'confirm:ledger-silent:silent-first']);
  assert.deepEqual(events.map((event) => [event.taskId, event.attemptId]), [
    ['ledger-task', 'ledger-first'], ['ledger-silent', 'silent-first'],
  ]);
  assert.deepEqual(reports, []);
});

test('memory-ledger bus upgrades, hands off and settles by target with one execution identity', async (t) => {
  const events: BackgroundTaskLifecycleEvent[] = [];
  const requests: RunnerRequest[] = [];
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger: new InMemoryBackgroundTaskLedgerV2(),
    runner: {
      async execute(req: RunnerRequest) {
        requests.push(req);
        return { text: '', asyncDispatched: true, asyncTargetId: CHILD };
      },
    },
    onLifecycle: (event) => { events.push(event); },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => { bus.dispose(); });
  const first = bus.dispatch({ turnNo: 1, source: 'early_rule', query: '粗略问题' });
  const second = bus.dispatch({ turnNo: 1, source: 'tool_call', query: QUERY, note: '原注记' });
  assert.equal(second.taskId, first.taskId);
  assert.equal(second.deduplicated, true);
  assert.equal(first.state(), 'queued');
  await nextTurn();
  assert.equal(first.state(), 'running');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.query, QUERY);
  assert.ok(requests[0]?.note?.startsWith('原注记\n\n'));
  assert.ok(requests[0]?.note?.includes(`taskId=${first.taskId}`));
  assert.ok(requests[0]?.note?.includes(`attemptId=${first.attemptId}`));
  assert.ok(requests[0]?.attemptId);
  assert.deepEqual([first, second].map((value) => identity(value).slice(0, 2)), [
    [first.taskId, first.attemptId], [first.taskId, first.attemptId],
  ]);
  bus.ingestExternalAnnouncement('[原意: 查天气]\n明天晴', 'happy', undefined, CHILD);
  assert.equal(first.state(), 'completed');
  assert.deepEqual(events.map((event) => [event.type, event.taskId, event.attemptId]),
    ['queued', 'upgraded', 'running', 'completed'].map((type) => [type, first.taskId, first.attemptId]));
  assert.equal(reports.length, 1);
  const report = reports[0];
  assert.ok(report);
  assert.deepEqual([report.taskId, report.attemptId], [first.taskId, first.attemptId]);
  assert.ok(report.announceId, '内存账本也必须由统一 Outbox 生成独立投递身份');
  assert.deepEqual(report.sourceRefs, [{ taskId: first.taskId, attemptId: first.attemptId }]);
  assert.equal(report.canonicalUser, '查天气');
  assert.equal(report.summary, '明天晴');
  assert.equal(bus.cancelAll(), false);
});

test('Live cancellation acknowledges the local task without claiming the child stopped', async (t) => {
  const host = makeHost(async () => ({ ...EMPTY_REPLY, asyncDispatched: true, asyncTargetId: CHILD }));
  let cancellations = 0;
  const orchestrator = new LiveOrchestrator({
    inner: { ...host.agent, cancelTurn() { cancellations += 1; } },
  });
  t.after(() => { orchestrator.dispose(); host.agent.setAnnouncer(null); });
  const reports: BackgroundTaskReport[] = [];
  orchestrator.setTaskReporter((report) => { reports.push(report); });
  orchestrator.attachAudioLane(liveLane());
  await dispatchLive(orchestrator.toEngine());
  const reply = await orchestrator.reply('别查了');
  assert.equal(cancellations, 1);
  assert.notEqual(reply.speech, '');
  assert.doesNotMatch(reply.speech,
    /已(?:经)?(?:成功)?(?:回滚|撤销|终止|杀掉|停止)(?:了)?(?:外部|子代理|作业|进程)|(?:外部|子代理|作业|进程).{0,8}已(?:经)?(?:停止|终止|回滚)/u);
  host.emit('被取消的子代理后来完成了', 'happy', { targetId: CHILD });
  assert.deepEqual(reports, []);
});

function emitResult(host: ReturnType<typeof makeHost>, key: TaskKey, text: string, meta: AnnounceMeta = {}) {
  host.emit(text, 'happy', { ...key, childId: CHILD, targetId: CHILD, ...meta });
}

function createRunning(
  ledger: BackgroundTaskLedgerV2,
  key: TaskKey,
  handoff?: PersistedHandoffBinding,
): TaskKey {
  const created = ledger.create({ ...key, query: QUERY, source: 'tool_call', silent: false });
  ledger.start(created.taskId, created.attemptId);
  if (handoff !== undefined) ledger.bindHandoff(created.taskId, created.attemptId, handoff);
  return created;
}

async function reopenWithRecovery(
  t: TestContext,
  seed: (ledger: BackgroundTaskLedgerV2) => void,
) {
  const { FileBackgroundTaskLedgerV2 } = await ledgerRuntime();
  const file = join(tempDir(t), 'background-tasks.jsonl');
  const first = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'old-process' });
  try { seed(first); } finally { first.close(); }
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'new-process' });
  try {
    ledger.markRecoveredUnknown(ledger.processEpoch);
  } catch (error) {
    ledger.close();
    throw error;
  }
  return { ledger, file };
}

test('recovered callbacks reject old attempt, wrong child, wrong or missing target, and missing envelope', async (t) => {
  const missingHandoff = { taskId: 'unbound-task', attemptId: 'unbound-first' };
  const resumable = { taskId: 'resumable-task', attemptId: 'resumable-first' };
  const job = { taskId: 'job-task', attemptId: 'job-first' };
  let retry!: TaskKey;
  const { ledger, file } = await reopenWithRecovery(t, (old) => {
    createRunning(old, PRIMARY, CHILD_HANDOFF);
    old.markUnknown(PRIMARY.taskId, PRIMARY.attemptId, 'host disconnected');
    const created = old.retry(PRIMARY.taskId, 'explicit user retry');
    old.start(created.taskId, created.attemptId);
    retry = created;
    createRunning(old, missingHandoff);
    createRunning(old, resumable, { ...CHILD_HANDOFF, childId: 'resumable-child', asyncTargetId: 'resumable-child' });
    createRunning(old, job, { kind: 'job', asyncTargetId: 'job-target', delegated: true });
  });
  assert.ok(retry);
  const host = makeHost();
  const snapshots: string[] = [];
  const reports: BackgroundTaskReport[] = [];
  let pipeline: ReturnType<typeof assembleLive> | undefined;
  try {
    assert.equal(current(ledger, retry).state, 'unknown');
    assert.equal(ledger.canContinue(resumable.taskId, resumable.attemptId), true);
    assert.equal(ledger.canContinue(missingHandoff.taskId, missingHandoff.attemptId), false);
    assert.equal(ledger.canContinue(job.taskId, job.attemptId), false);
    pipeline = assembleLive(host.agent, ledger);
    pipeline.agent.setTaskReporter?.((report) => { reports.push(report); });
    pipeline.agent.attachAudioLane?.(liveLane(snapshots));
    await nextTurn();
    const baseline = ledgerEvents(file);
    const initialSnapshots = [...snapshots];
    emitResult(host, PRIMARY, '已被取代的结果');
    emitResult(host, retry, '错 child', { childId: 'other-child' });
    emitResult(host, retry, '缺 child', { childId: undefined });
    emitResult(host, retry, '错 target', { targetId: 'other-target' });
    emitResult(host, retry, '缺 target', { targetId: undefined });
    host.emit('无信封的恢复回调', 'happy', { targetId: CHILD });
    emitResult(host, missingHandoff, '有信封但无持久移交');
    emitResult(host, job, 'job 的目标不匹配', { targetId: CHILD });
    assert.deepEqual(ledgerEvents(file), baseline);
    assert.equal(reports.length, 0);
    assert.deepEqual(snapshots, initialSnapshots);
    assert.equal(current(ledger, retry).state, 'unknown');
    assert.equal(current(ledger, missingHandoff).state, 'unknown');

    emitResult(host, retry, '[原意: 查北京明天天气]\n明天晴');
    emitResult(host, retry, '重复回调不应覆盖');
    emitResult(host, job, '作业完成', { targetId: 'job-target', childId: 'irrelevant-to-job' });
    const appended = ledgerEvents(file).slice(baseline.length);
    assert.deepEqual(appended.map((event) => [event.type, event.taskId, event.attemptId]), [
      ['attempt.result', retry.taskId, retry.attemptId],
      ['announce.enqueued', retry.taskId, retry.attemptId],
      ['attempt.result', job.taskId, job.attemptId],
      ['announce.enqueued', job.taskId, job.attemptId],
    ]);
    assert.equal(current(ledger, PRIMARY).result, undefined);
    assert.equal(current(ledger, retry).result?.canonicalUser, '查北京明天天气');
    const retryAnnouncement = announcementsFor(ledger, retry)[0];
    const jobAnnouncement = announcementsFor(ledger, job)[0];
    assert.ok(retryAnnouncement);
    assert.ok(jobAnnouncement);
    assert.equal(retryAnnouncement.status, 'pending');
    assert.equal(jobAnnouncement.status, 'pending');
    assert.deepEqual(reports.map((report) => [report.taskId, report.attemptId, report.summary]), [
      [retry.taskId, retry.attemptId, '明天晴'],
      [job.taskId, job.attemptId, '作业完成'],
    ]);
    assert.deepEqual(reports.map((report) => report.announceId), [
      retryAnnouncement.announceId, jobAnnouncement.announceId,
    ]);
    assert.deepEqual(reports[0]?.sourceRefs, [retry]);
    assert.deepEqual(host.calls, [], '恢复及接收迟到结果不执行宿主轮次');
  } finally {
    pipeline?.dispose();
    host.agent.setAnnouncer(null);
    ledger.close();
  }
});

test('pending cancel survives recovery and only the first matching result is deferred', async (t) => {
  const confirmed = { taskId: 'cancelled-task', attemptId: 'cancelled-first' };
  const { ledger, file } = await reopenWithRecovery(t, (old) => {
    createRunning(old, PRIMARY, CHILD_HANDOFF);
    assert.equal(old.requestCancel(PRIMARY.taskId, PRIMARY.attemptId, 'user_cancel'), true);
    createRunning(old, confirmed, { ...CHILD_HANDOFF, childId: 'other-child', asyncTargetId: 'other-child' });
    assert.equal(old.requestCancel(confirmed.taskId, confirmed.attemptId, 'user_cancel'), true);
  });
  const host = makeHost();
  const reports: BackgroundTaskReport[] = [];
  let pipeline: ReturnType<typeof assembleLive> | undefined;
  let rejectedAnnounceId: string | undefined;
  try {
    pipeline = assembleLive(host.agent, ledger);
    pipeline.agent.setTaskReporter?.((report) => { reports.push(report); });
    const baseline = ledgerEvents(file);
    assert.equal(current(ledger, PRIMARY).state, 'unknown');
    assert.equal(current(ledger, PRIMARY).cancelRequested, true);
    emitResult(host, PRIMARY, '错目标不能进入暂存', { targetId: 'another-target' });
    emitResult(host, PRIMARY, '[原意: 查天气]\n明天晴');
    emitResult(host, PRIMARY, '重复结果不能覆盖暂存');
    assert.deepEqual(ledgerEvents(file).slice(baseline.length).map((event) => event.type), [
      'attempt.result_deferred',
    ]);
    assert.equal(current(ledger, PRIMARY).state, 'unknown');
    assert.equal(current(ledger, PRIMARY).deferredResult?.summary, '明天晴');
    assert.deepEqual(announcementsFor(ledger, PRIMARY), []);
    assert.deepEqual(reports, []);
    const rejected = ledger.rejectCancel(PRIMARY.taskId, PRIMARY.attemptId, 'explicit rejection');
    assert.equal(rejected.outcome, 'rejected');
    const rejectedAnnouncement = rejected.announcement;
    assert.ok(rejectedAnnouncement);
    rejectedAnnounceId = rejectedAnnouncement.announceId;
    assert.deepEqual(rejectedAnnouncement.sourceRefs, [PRIMARY]);
    assert.equal(rejectedAnnouncement.status, 'pending');
    assert.equal(rejectedAnnouncement.payload.speech, '明天晴');
    assert.deepEqual(ledgerEvents(file).slice(baseline.length).map((event) => event.type), [
      'attempt.result_deferred', 'attempt.cancel_rejected', 'announce.enqueued',
    ]);
    assert.equal(current(ledger, PRIMARY).state, 'completed');

    const otherTarget = { targetId: 'other-child', childId: 'other-child' };
    emitResult(host, confirmed, '稍后取消的暂存结果', otherTarget);
    assert.equal(current(ledger, confirmed).deferredResult?.summary, '稍后取消的暂存结果');
    ledger.confirmCancelled(confirmed.taskId, confirmed.attemptId);
    const afterConfirm = ledgerEvents(file);
    emitResult(host, confirmed, '确认取消后的迟到结果', otherTarget);
    assert.deepEqual(ledgerEvents(file), afterConfirm);
    assert.equal(current(ledger, confirmed).state, 'cancelled');
    assert.deepEqual(announcementsFor(ledger, confirmed), []);
    assert.equal(reports.length, 0);

    // v2：不再 claim/commit 到第二个文件；待播条目就是账本 Outbox 的那一条。
    const pending = ledger.outbox.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.announceId, rejectedAnnounceId);
    assert.equal(pending[0]?.payload.speech, '明天晴');
    assert.deepEqual(pending[0]?.sourceRefs, [PRIMARY]);
    assert.equal(ledger.outbox.listPending().length, 1, '重复列举不得复制条目');
  } finally {
    pipeline?.dispose();
    host.agent.setAnnouncer(null);
    ledger.close();
  }
  assert.ok(rejectedAnnounceId);
  // Reopening verifies that the test exercised durable state and released the writer lock.
  const reopened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'inspect-process' });
  try {
    const pending = reopened.outbox.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.announceId, rejectedAnnounceId);
    assert.equal(pending[0]?.status, 'pending');
    assert.equal(current(reopened, PRIMARY).state, 'completed');
  } finally {
    reopened.close();
  }
});

function liveItem(key: TaskKey, speech: string): DeliveryItem {
  return { ...key, announceId: announceIdOf(key), sourceRefs: [key], speech, query: QUERY };
}

function liveReport(key: TaskKey, summary: string): BackgroundTaskReport {
  return {
    ...key, announceId: announceIdOf(key), sourceRefs: [key],
    source: 'tool_call', query: QUERY, summary,
  };
}

function lifecycle(key: TaskKey, status: 'queued' | 'running' | 'upgraded' | 'cancelled'):
  Extract<LiveSessionEvent, { type: 'task.lifecycle' }> {
  return { type: 'task.lifecycle', ...key, status, source: 'tool_call', query: QUERY };
}

function settled(item: DeliveryItem, outcome: 'spoken' | 'dropped'):
  Extract<LiveSessionEvent, { type: 'announce.settled' }> {
  return { type: 'announce.settled', ...item, outcome, summary: item.speech };
}

test('Live retry resets the terminal projection and ignores old lifecycle, result and delivery', () => {
  const old = liveItem(PRIMARY, '旧版结论');
  const fresh = liveItem(SECOND, '新版结论');
  let state = initialLiveSessionState();
  const step = (event: LiveSessionEvent) => {
    const reduced = reduceLiveSession(state, event);
    state = reduced.state;
    return reduced.effects;
  };
  const task = (): LiveTaskRecord => {
    const entry = state.tasks[PRIMARY.taskId];
    assert.ok(entry);
    return entry;
  };
  step(lifecycle(PRIMARY, 'queued'));
  step(lifecycle(PRIMARY, 'running'));
  step({ type: 'task.completed', report: { ...liveReport(PRIMARY, old.speech), verbatim: '旧版全文' } });
  step(settled(old, 'spoken'));
  const oldTerminal = task();
  const duplicateQueue = step(lifecycle(PRIMARY, 'queued'));
  const afterDuplicate = task();
  const unqueuedRunning = step(lifecycle(SECOND, 'running'));
  const beforeRetry = task();
  step(lifecycle(SECOND, 'queued'));
  const retryQueued = task();
  const beforeStale = state;
  const staleEffects = [
    step(lifecycle(PRIMARY, 'upgraded')),
    step(lifecycle(PRIMARY, 'running')),
    step(lifecycle(PRIMARY, 'cancelled')),
    step({ type: 'task.completed', report: liveReport(PRIMARY, '不应回写的旧结果') }),
    step({ type: 'task.failed', report: liveReport(PRIMARY, '不应回写的旧失败') }),
    step(settled(old, 'dropped')),
  ];
  const afterStale = state;
  step(lifecycle(SECOND, 'running'));
  const completion = step({ type: 'task.completed', report: liveReport(SECOND, fresh.speech) });
  const duplicate = step({ type: 'task.completed', report: liveReport(SECOND, '重复结果') });
  // 旧 attempt 的投递身份绝不能结算新 attempt 的投影。
  const staleDelivery: DeliveryItem = { ...fresh, attemptId: old.attemptId };
  step(settled(staleDelivery, 'dropped'));
  const beforeSpoken = task();
  step(settled(fresh, 'spoken'));

  assert.equal(oldTerminal.delivered, 'spoken');
  assert.deepEqual(duplicateQueue, []);
  assert.deepEqual(afterDuplicate, oldTerminal);
  assert.deepEqual(unqueuedRunning, []);
  assert.deepEqual(beforeRetry, oldTerminal);
  assert.deepEqual(
    [retryQueued.state, retryQueued.attemptId, retryQueued.summary, retryQueued.verbatim, retryQueued.delivered],
    ['queued', SECOND.attemptId, undefined, undefined, 'pending'],
  );
  assert.equal(retryQueued.executed, false);
  assert.notEqual(retryQueued.attemptId, oldTerminal.attemptId);
  assert.deepEqual(staleEffects.flat(), []);
  assert.deepEqual(afterStale, beforeStale);
  assert.equal(beforeSpoken.delivered, 'pending');
  assert.equal(beforeSpoken.summary, fresh.speech);
  assert.deepEqual(completion.flatMap((effect) =>
    effect.type === 'deliver_report' ? [identity(effect.report)] : []), [identity(fresh)]);
  assert.deepEqual(duplicate, []);
  assert.deepEqual([task().attemptId, task().delivered], [SECOND.attemptId, 'spoken']);
});

test('old delivery plays first and cannot suppress a new delivery for the same task', async (t) => {
  const host = makeHost();
  const orchestrator = new LiveOrchestrator({ inner: host.agent });
  t.after(() => { orchestrator.dispose(); host.agent.setAnnouncer(null); });
  const prompts: string[] = [];
  const played: string[] = [];
  const lane: LiveAudioLane = {
    ...liveLane(),
    enqueueSpeech: (prompt) => { prompts.push(prompt); return audioAnswer('已播'); },
  };
  orchestrator.attachAudioLane(lane);
  const oldAnnouncement = orchestrator.outbox.enqueue({
    sourceRefs: [PRIMARY], payload: { speech: '旧版播报正文', query: QUERY },
  });
  const freshAnnouncement = orchestrator.outbox.enqueue({
    sourceRefs: [SECOND], payload: { speech: '新版播报正文', query: QUERY },
  });
  const old: DeliveryItem = { ...liveItem(PRIMARY, '旧版播报正文'), announceId: oldAnnouncement.announceId };
  const fresh: DeliveryItem = { ...liveItem(SECOND, '新版播报正文'), announceId: freshAnnouncement.announceId };
  const skipChecks: boolean[] = [];
  for (const item of [old, fresh, fresh]) {
    skipChecks.push(orchestrator.shouldSkipBackgroundReport(item));
    assert.equal(await orchestrator.speakBackgroundReport(item, async (answer) => {
      let spokenBytes = 0;
      for await (const chunk of answer.chunks) spokenBytes += chunk.length;
      played.push(item.speech);
      return { spokenBytes, interrupted: false, transcript: answer.transcript() };
    }), 'spoken');
  }
  assert.deepEqual(played, [old.speech, fresh.speech]);
  assert.deepEqual(skipChecks, [false, false, true]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0] ?? '', /旧版播报正文/u);
  assert.match(prompts[1] ?? '', /新版播报正文/u);
  assert.equal(orchestrator.outbox.get(oldAnnouncement.announceId)?.status, 'delivered');
  assert.equal(orchestrator.outbox.get(freshAnnouncement.announceId)?.status, 'delivered');
});

test('announce failure retains pending and clear drops only the selected delivery identity', async (t) => {
  const host = makeHost();
  const logs: string[] = [];
  const orchestrator = new LiveOrchestrator({ inner: host.agent, log: (line) => { logs.push(line); } });
  const clock = new VirtualClock();
  const oldAnnouncement = orchestrator.outbox.enqueue({
    sourceRefs: [PRIMARY], payload: { speech: '旧播报失败', query: QUERY },
  });
  const freshAnnouncement = orchestrator.outbox.enqueue({
    sourceRefs: [SECOND], payload: { speech: '新播报仍待播', query: QUERY },
  });
  const old: DeliveryItem = { ...liveItem(PRIMARY, '旧播报失败'), announceId: oldAnnouncement.announceId };
  const fresh: DeliveryItem = { ...liveItem(SECOND, '新播报仍待播'), announceId: freshAnnouncement.announceId };
  const failures: Array<{ item: DeliveryItem; error: Error }> = [];
  const drops: DeliveryItem[] = [];
  const playError = new Error('fixture playback failure');
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    allowTtsFallback: false,
    shouldSkipAnnounce: (item) => orchestrator.shouldSkipBackgroundReport(item),
    speakAnnounce: () => Promise.reject(playError),
    onAnnounceFailed(item, error) {
      failures.push({ item, error });
      orchestrator.noteAnnounceFailure(item, error);
    },
    onAnnounceDropped(item) {
      drops.push(item);
      orchestrator.settleAnnounceDropped(item);
    },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  t.after(() => {
    scheduler.dispose();
    orchestrator.dispose();
    host.agent.setAnnouncer(null);
    assert.equal(clock.pending, 0);
  });
  scheduler.enqueue(old);
  const firstAttempt = clock.nextDue(Infinity);
  await clock.runUntil(firstAttempt ?? clock.now());
  const skipWhilePending = orchestrator.shouldSkipBackgroundReport(old);
  assert.equal(scheduler.pendingCount, 1);
  scheduler.clear();
  assert.deepEqual(failures, [{ item: old, error: playError }]);
  assert.equal(skipWhilePending, false);
  assert.deepEqual(drops, [old]);
  assert.equal(orchestrator.shouldSkipBackgroundReport(old), true);
  assert.equal(orchestrator.shouldSkipBackgroundReport(fresh), false);
  assert.equal(orchestrator.outbox.get(oldAnnouncement.announceId)?.status, 'dismissed');
  assert.equal(orchestrator.outbox.get(freshAnnouncement.announceId)?.status, 'pending');
  assert.ok(logs.some((line) => line.includes(oldAnnouncement.announceId) && line.includes(playError.message)),
    '失败日志应能区分同一 task 的两次 delivery，且失败仍然可重试');
});

test('production Live settlement records dropped on the same ledger and leaves failed playback pending', async (t) => {
  const { ledger, file } = await reopenWithRecovery(t, (old) => {
    createRunning(old, PRIMARY, CHILD_HANDOFF);
    old.recordResult(PRIMARY.taskId, PRIMARY.attemptId, {
      attemptId: PRIMARY.attemptId, status: 'completed', summary: '第一次结论',
    });
    const retry = old.retry(PRIMARY.taskId, 'explicit user retry');
    old.start(retry.taskId, retry.attemptId);
    old.recordResult(retry.taskId, retry.attemptId, {
      attemptId: retry.attemptId, status: 'completed', summary: '第二次结论',
    });
  });
  const host = makeHost();
  let pipeline: ReturnType<typeof assembleLive> | undefined;
  try {
    pipeline = assembleLive(host.agent, ledger);
    const retryId = ledger.get(PRIMARY.taskId)?.activeAttemptId;
    assert.ok(retryId);
    const retryRef = { taskId: PRIMARY.taskId, attemptId: retryId };
    const oldAnnouncement = announcementsFor(ledger, PRIMARY)[0];
    const freshAnnouncement = announcementsFor(ledger, retryRef)[0];
    assert.ok(oldAnnouncement);
    assert.ok(freshAnnouncement);
    const old: DeliveryItem = {
      ...liveItem(PRIMARY, '第一次结论'),
      announceId: oldAnnouncement.announceId,
      sourceRefs: oldAnnouncement.sourceRefs,
    };
    const fresh: DeliveryItem = {
      ...liveItem(retryRef, '第二次结论'),
      announceId: freshAnnouncement.announceId,
      sourceRefs: freshAnnouncement.sourceRefs,
    };
    const before = ledgerEvents(file);
    pipeline.onAnnounceFailed?.(old, new Error('fixture playback failure'));
    assert.deepEqual(ledgerEvents(file), before, '播放失败仍可重试');
    pipeline.onAnnounceDropped?.(old);
    assert.deepEqual(ledgerEvents(file).slice(before.length).map((event) =>
      [event.type, event.taskId, event.attemptId]), [['announce.attempted', PRIMARY.taskId, PRIMARY.attemptId]]);
    assert.equal(ledger.outbox.get(oldAnnouncement.announceId)?.status, 'dismissed');
    assert.equal(ledger.outbox.get(freshAnnouncement.announceId)?.status, 'pending');
    assert.equal(pipeline.shouldSkipAnnounce?.(old), true);
    assert.equal(pipeline.shouldSkipAnnounce?.(fresh), false);
  } finally {
    pipeline?.dispose();
    host.agent.setAnnouncer(null);
    ledger.close();
  }
});

test('VoiceAgent strips the result envelope and FrontedAgent preserves its AnnounceMeta', () => {
  const session: Pick<DshSession, 'onAnnounce'> = { onAnnounce: null };
  const voice = new VoiceAgent(session as DshSession);
  const fronted = new FrontedAgent({ inner: voice, apiKey: '', speculate: false });
  const calls: Array<Parameters<AgentAnnouncer>> = [];
  fronted.setAnnouncer((...args) => { calls.push(args); });
  try {
    assert.ok(session.onAnnounce);
    session.onAnnounce(envelope(PRIMARY, '[原意: 查天气]\n[开心]**明天晴**'));
    assert.equal(calls.length, 1);
    const [speech, emotion, meta] = calls[0]!;
    assert.deepEqual([speech, emotion, meta?.taskId, meta?.attemptId, meta?.childId], [
      '[原意: 查天气]\n明天晴', 'happy', PRIMARY.taskId, PRIMARY.attemptId, CHILD,
    ]);
  } finally {
    fronted.setAnnouncer(null);
    session.onAnnounce = null;
  }
});

test('assembled Live enqueues the offline delivery identity atomically with the recorded result', async (t) => {
  const file = join(tempDir(t), 'background-tasks.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'fixture-epoch' });
  const trace: string[] = [];
  const create = ledger.create.bind(ledger);
  const start = ledger.start.bind(ledger);
  const recordResult = ledger.recordResult.bind(ledger);
  t.mock.method(ledger, 'create', (input: CreateTaskV2Input) => {
    trace.push('create');
    return create(input);
  });
  t.mock.method(ledger, 'start', (taskId: string, attemptId: string) => {
    trace.push('start');
    start(taskId, attemptId);
  });
  t.mock.method(ledger, 'recordResult', (
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
    options?: RecordResultV2Options,
  ) => {
    trace.push(`result:${label({ taskId, attemptId })}:${result.verbatim ?? result.summary}`);
    return recordResult(taskId, attemptId, result, options);
  });
  const host = makeHost(async () => ({
    text: '[开心][VERBATIM]端口是 8080', speech: '端口是 8080', emotion: 'happy',
  }));
  const pipeline = assembleLive(host.agent, ledger);
  let announcementId: string | undefined;
  try {
    pipeline.agent.attachAudioLane?.(liveLane());
    pipeline.agent.setAnnouncer?.(null);
    pipeline.agent.setTaskReporter?.(null); // The connection's disconnect path.
    await dispatchLive(pipeline.engine);
    const pending = ledger.outbox.listPending();
    assert.equal(pending.length, 1);
    const announcement = pending[0];
    assert.ok(announcement);
    announcementId = announcement.announceId;
    const ref = announcement.sourceRefs[0];
    assert.ok(ref);
    assert.deepEqual(announcement.payload, {
      speech: '端口是 8080',
      summary: '端口是 8080',
      verbatim: '端口是 8080',
      emotion: 'happy',
      query: QUERY,
    });
    assert.deepEqual(trace, ['create', 'start', `result:${label(ref)}:端口是 8080`]);
    // v2：结果与 announce.enqueued 必须属于同一 tx，而不是先落结果、稍后再补播报。
    const events = ledgerEvents(file);
    const resultIndex = events.findIndex((event) => event.type === 'attempt.result');
    const enqueuedIndex = events.findIndex((event) => event.type === 'announce.enqueued');
    assert.ok(resultIndex >= 0, '必须写 attempt.result');
    assert.equal(enqueuedIndex, resultIndex + 1, 'announce.enqueued 必须紧跟 attempt.result');
    const resultEvent = events[resultIndex];
    const enqueuedEvent = events[enqueuedIndex];
    assert.ok(resultEvent?.tx);
    assert.ok(enqueuedEvent?.tx);
    assert.equal(resultEvent.tx.total, 2);
    assert.equal(enqueuedEvent.tx.id, resultEvent.tx.id);
    assert.equal(enqueuedEvent.tx.index, resultEvent.tx.index + 1);

    // 跨重启仍能按同一个 announceId 补播。
    pipeline.dispose();
    ledger.close();
    const reopened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'inspect-process' });
    try {
      const replay = reopened.outbox.listPending();
      assert.equal(replay.length, 1);
      assert.equal(replay[0]?.announceId, announcement.announceId);
      assert.equal(replay[0]?.status, 'pending');
    } finally {
      reopened.close();
    }
  } finally {
    pipeline.dispose();
    host.agent.setAnnouncer(null);
    ledger.close();
  }
  assert.ok(announcementId);
});

function connection(
  t: TestContext,
  clock: VirtualClock,
  agent: AgentProvider,
  overrides: Partial<VoiceSessionOptions>,
) {
  let handlers: ConnectionHandlers | undefined;
  let closed = false;
  const transport = {
    remote: 'fixture-device',
    get isClosed() { return closed; },
    bind(value: ConnectionHandlers) { handlers = value; },
    sendAudio() {}, sendControl() {}, sendCall() { return true; }, sendWelcome() {},
    end() { close(); },
  } satisfies Pick<Connection, 'remote' | 'isClosed' | 'bind' | 'sendAudio' |
    'sendControl' | 'sendCall' | 'sendWelcome' | 'end'>;
  function close() {
    if (closed) return;
    closed = true;
    handlers?.onClose('fixture closed');
    handlers = undefined;
  }
  const control = { port: 0, setHandlers() {}, close() {} };
  const service: VoiceService = {
    control: control as VoiceService['control'], activeSlot: { current: null },
  };
  const voice = new VoiceConnection(transport as unknown as Connection, {
    port: 0, host: '127.0.0.1', ffmpegPath: 'ffmpeg',
    agent, clock, stt: cannedStt(), tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
    playbackTailMs: 0, archiveDir: '', archiveMaxMb: 1, archiveKeep: 1,
    photoDir: '', controlPort: 0, photoTimeoutMs: 1_000, imageQuestion: '',
    pipelineMode: 'live',
    ...overrides,
  }, resolveDeviceLink({
    proto: 2, deviceId: 'fixture-device',
    capabilities: {
      audioIn: 'pcm16', capture: {}, presence: false, power: false, summon: false,
      listenStart: false, played: false, ignorePhrases: [],
    },
  }), service);
  service.activeSlot.current = voice;
  t.after(close);
  voice.start();
  return { close, voice };
}

test('connection passes online AnnounceMeta and task reports through DialogRuntime to playback', async (t) => {
  const clock = new VirtualClock();
  const host = makeHost();
  const played: DeliveryItem[] = [];
  const fallback: DeliveryItem[] = [];
  const canned: string[] = [];
  const baseTts = silentTts(24_000);
  const active = connection(t, clock, host.agent, {
    // 非 verbatim 的在线播报走自定义 speakAnnounce；verbatim 汇报按设计走
    // speakCanned（外部 TTS）并在完成后由 onFallbackAnnounceSpoken 回报。
    pipelineMode: 'cascade',
    tts: {
      ...baseTts,
      synthesize(text: string) {
        canned.push(text);
        return baseTts.synthesize(text);
      },
    },
    async speakAnnounce(item) { played.push(item); return 'spoken'; },
    onFallbackAnnounceSpoken(item) { fallback.push(item); },
  });
  host.emit('在线直送播报', 'happy', {
    ...PRIMARY, childId: CHILD, targetId: CHILD,
  });
  const sendReport = host.reporter;
  assert.ok(sendReport);
  sendReport({ ...liveReport(SECOND, '摘要'), verbatim: '准确正文', emotion: 'happy', needsConfirm: '继续吗？' });
  await clock.runUntil(5_000);
  active.close();
  assert.equal(clock.pending, 0);
  assert.equal(host.announcer, null);
  assert.equal(host.reporter, null);
  assert.deepEqual(played.map((item) => [
    item.taskId, item.attemptId, item.announceId, item.speech, item.emotion, item.needsConfirm,
  ]), [
    [PRIMARY.taskId, PRIMARY.attemptId, undefined, '在线直送播报', 'happy', undefined],
  ]);
  assert.deepEqual(fallback.map((item) => [
    item.taskId, item.attemptId, item.announceId, item.speech, item.emotion, item.needsConfirm,
  ]), [
    [SECOND.taskId, SECOND.attemptId, announceIdOf(SECOND), '准确正文', 'happy', '继续吗？'],
  ]);
  assert.deepEqual(canned, ['准确正文'], 'verbatim 汇报必须走逐字朗读通道');
});

test('connection replays pending outbox entries and leaves them pending through disconnect', async (t) => {
  const clock = new VirtualClock();
  const host = makeHost();
  const outbox = new InMemoryAnnouncementOutbox();
  const announcement = outbox.enqueue({
    sourceRefs: [PRIMARY],
    payload: {
      speech: '离线播报', emotion: 'happy', query: QUERY, needsConfirm: '继续吗？',
    },
  });
  const trace: string[] = [];
  const listPending = outbox.listPending.bind(outbox);
  t.mock.method(outbox, 'listPending', () => {
    trace.push('listPending');
    return listPending();
  });
  const played: DeliveryItem[] = [];
  let finish!: (outcome: 'defer') => void;
  const pending = new Promise<'defer'>((resolve) => { finish = resolve; });
  try {
    const active = connection(t, clock, host.agent, {
      outbox,
      speakAnnounce(item) {
        played.push(item);
        return pending;
      },
    });
    await clock.runUntil(5_000);
    active.close();
  } finally {
    finish('defer');
    await pending;
    await nextTurn();
  }
  assert.equal(played.length, 1);
  const item = played[0];
  assert.ok(item);
  assert.deepEqual([item.announceId, item.taskId, item.attemptId, item.speech], [
    announcement.announceId, PRIMARY.taskId, PRIMARY.attemptId, '离线播报',
  ]);
  assert.deepEqual(item.sourceRefs, [PRIMARY]);
  assert.equal(item.needsConfirm, '继续吗？');
  // 没有 claim()/commit()/push()：连接只读 pending，断连后条目仍在原处。
  assert.deepEqual(trace, ['listPending']);
  assert.equal(outbox.get(announcement.announceId)?.status, 'pending');
  assert.equal(outbox.listPending().length, 1);
  assert.equal(clock.pending, 0);
});

test('assembled Live dispose detaches the host callback and absorbs an in-flight result', async (t) => {
  const calls: string[] = [];
  let finish!: (reply: AgentReplyView) => void;
  const pending = new Promise<AgentReplyView>((resolve) => { finish = resolve; });
  const host = makeHost(() => pending);
  const ledger = ledgerPort({
    create() { return PRIMARY; },
    start() {},
    recordResult() {
      calls.push('recordResult');
      return { outcome: 'recorded' };
    },
    requestCancel() { calls.push('requestCancel'); return true; },
    confirmCancelled() { calls.push('confirmCancelled'); },
    markUnknown() { calls.push('markUnknown'); },
  });
  const pipeline = assembleLive(host.agent, ledger);
  try {
    pipeline.agent.attachAudioLane?.(liveLane());
    pipeline.agent.setTaskReporter?.(() => { calls.push('report'); });
    await dispatchLive(pipeline.engine);
    assert.deepEqual(host.calls, ['reply']);
    const stale = host.announcer;
    pipeline.dispose();
    pipeline.dispose();
    finish({ text: '迟到结果', speech: '迟到结果' });
    stale?.('迟到的宿主回调', 'happy', { ...PRIMARY, childId: CHILD, targetId: CHILD });
    await nextTurn();
    assert.ok(!calls.includes('recordResult') && !calls.includes('report'));
    assert.equal(host.announcer, null);
  } finally {
    finish(EMPTY_REPLY);
    pipeline.dispose();
    host.agent.setAnnouncer(null);
    await pending;
    await nextTurn();
  }
});

// Keep main's own CLI assembly and exit path. Replace the final listen call,
// and fail immediately if the probe tries to start a process or use a socket.
const STARTUP_MARKER = 'TASK_LEDGER_STARTUP_PROBE ';
const startupProbe = `
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import net from 'node:net';
const forbidden = (operation) => () => { throw new Error('unexpected startup ' + operation); };
for (const operation of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[operation] = forbidden(operation);
}
net.Server.prototype.listen = forbidden('listen');
net.Socket.prototype.connect = forbidden('connect');
globalThis.fetch = forbidden('fetch');
syncBuiltinESMExports();
const hostCalls = [];
globalThis.taskLedgerStartupHostCalls = hostCalls;
const base = pathToFileURL(process.argv[1]);
const { DshSession } = await import(new URL('./session.ts', base));
const { SubagentContinuationAdapter } = await import(new URL('./subagent-continuation.ts', base));
for (const [prototype, names] of [
  [DshSession.prototype, ['ask', 'resumeForContinuation', 'askContinuation']],
  [SubagentContinuationAdapter?.prototype, ['continue']],
]) {
  if (prototype === undefined) continue;
  for (const name of names) {
    if (typeof prototype[name] !== 'function') continue;
    prototype[name] = () => {
      hostCalls.push(name);
      throw new Error('unexpected startup host call ' + name);
    };
  }
}
const serve = ${JSON.stringify(`
import { existsSync } from 'node:fs';
export async function runVoiceServer(options) {
  const state = Reflect.get(options.agent, 'state');
  const observation = {
    lock: existsSync(process.env.TASK_LEDGER_PROBE_LOCK),
    hostCalls: globalThis.taskLedgerStartupHostCalls,
    backlog: options.outbox?.listPending().map(({ announceId, sourceRefs, payload }) =>
      [payload.speech, payload.verbatim, sourceRefs[0]?.taskId, sourceRefs[0]?.attemptId, announceId]),
    liveState: Object.values(state?.tasks ?? {}).map(({ taskId, attemptId, state }) => [taskId, attemptId, state]),
  };
  process.stdout.write(${JSON.stringify(STARTUP_MARKER)} + JSON.stringify(observation) + '\\n');
  return 0;
}
`)};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './voice-session.ts' && context.parentURL?.endsWith('/src/main.ts')) {
      return { url: 'data:text/javascript;base64,' + Buffer.from(serve).toString('base64'), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
`;

interface StartupObservation {
  readonly lock: boolean;
  readonly hostCalls: readonly string[];
  readonly backlog: readonly unknown[];
  readonly liveState: readonly unknown[];
}

function startCli(dir: string, ledgerPath: string | undefined, mode: 'live' | 'cascade' = 'live') {
  mkdirSync(join(dir, '.voice-agent'), { recursive: true });
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const expectedFile = ledgerPath || join(dir, '.voice-agent', 'background-tasks.jsonl');
  const child = spawnSync(process.execPath, [
    '--import', `data:text/javascript;base64,${Buffer.from(startupProbe).toString('base64')}`,
    main, '--listen', '8123', '--agent', 'dsh', '--dsh-sdk',
    '--stt', mode === 'live' ? 'qwen-realtime' : 'canned', '--tts', 'silent',
    '--work-dir', dir,
  ], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 10_000, // Watchdog for a stuck child, independent of event ordering.
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir,
      VOICE_AGENT_SESSION: join(dir, 'session.json'),
      ...(ledgerPath === undefined ? {} : { MIAI_TASK_LEDGER_FILE: ledgerPath }),
      TASK_LEDGER_PROBE_LOCK: `${expectedFile}.lock`,
      VOICE_PIPELINE: mode, VOICE_VAD: 'energy', TURN_JUDGE: '0',
      KEEPALIVE_MINUTES: '0', FAST_LANE: '0', FAST_LANE_SPECULATE: '0',
      LIVE_API_KEY: 'fixture-key', DASHSCOPE_API_KEY: 'fixture-key',
      VOICE_REFINE_ASR: '0', QWEN_ASR_CORPUS: '0',
    },
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return child;
}

function observed(child: ReturnType<typeof startCli>): StartupObservation {
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const line = child.stdout.split(/\r?\n/u).find((value) => value.startsWith(STARTUP_MARKER));
  assert.ok(line, child.stdout + child.stderr);
  return JSON.parse(line.slice(STARTUP_MARKER.length)) as StartupObservation;
}

test('main opens the default ledger and honors empty opt-out in Cascade', (t) => {
  const defaultHome = tempDir(t);
  const disabledHome = tempDir(t);
  const enabled = observed(startCli(defaultHome, undefined, 'cascade'));
  const disabled = observed(startCli(disabledHome, '', 'cascade'));
  const disabledLive = observed(startCli(disabledHome, '', 'live'));
  assert.deepEqual([enabled.hostCalls, disabled.hostCalls, disabledLive.hostCalls], [[], [], []]);
  assert.deepEqual([enabled.lock, disabled.lock, disabledLive.lock], [true, false, false]);
  assert.equal(existsSync(join(defaultHome, '.voice-agent', 'background-tasks.jsonl.lock')), false);
  assert.equal(existsSync(join(disabledHome, '.voice-agent', 'background-tasks.jsonl')), false);
});

test('main recovers history and projects the active attempt before listening without spawning dsh', async (t) => {
  const { FileBackgroundTaskLedgerV2 } = await ledgerRuntime();
  const dir = tempDir(t);
  const file = join(dir, 'override-ledger.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'previous-runtime' });
  let retry: TaskKey | undefined;
  let announceId: string | undefined;
  try {
    createRunning(ledger, PRIMARY, CHILD_HANDOFF);
    const recorded = ledger.recordResult(PRIMARY.taskId, PRIMARY.attemptId, {
      attemptId: PRIMARY.attemptId, status: 'completed', summary: '旧结论', verbatim: '旧结论全文',
    });
    if (recorded.outcome !== 'recorded') assert.fail('fixture result must be recorded');
    assert.ok(recorded.announcement);
    announceId = recorded.announcement.announceId;
    retry = ledger.retry(PRIMARY.taskId, 'requested before shutdown');
    const conflict = startCli(dir, file);
    assert.notEqual(conflict.status, 0);
    assert.doesNotMatch(conflict.stdout, new RegExp(STARTUP_MARKER, 'u'));
    assert.ok(existsSync(`${file}.lock`), '第二个进程不能释放持锁者的锁');
  } finally {
    ledger.close();
  }
  assert.ok(retry);
  assert.ok(announceId);
  const startup = observed(startCli(dir, file));
  assert.equal(startup.lock, true);
  assert.deepEqual(startup.hostCalls, []);
  assert.deepEqual(startup.backlog, [['旧结论', '旧结论全文', PRIMARY.taskId, PRIMARY.attemptId, announceId]]);
  assert.deepEqual(startup.liveState, [[retry.taskId, retry.attemptId, 'unknown']]);
  assert.equal(existsSync(`${file}.lock`), false);
  const after = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'inspect-runtime' });
  try {
    assert.equal(current(after, retry).state, 'unknown');
    assert.equal(after.outbox.get(announceId)?.status, 'pending');
    const events = ledgerEvents(file);
    const recovered = events.findIndex((event) => event.type === 'attempt.recovered_unknown');
    assert.equal(recovered, events.length - 1, '恢复后不能再派发或续作');
    assert.equal(events[recovered]?.attemptId, retry.attemptId);
  } finally {
    after.close();
  }
});

// 覆盖矩阵（v2：Outbox announceId/sourceRefs 是唯一投递身份）
// S3 → assembled Live 在同一批 WAL 中提交结果与待播条目
//      main recovers history and projects the active attempt before listening without spawning dsh
// S4 → bus cancellation requests precede each confirmation even when the aggregate is false
//      pending cancel survives recovery and only the first matching result is deferred
// S5 → assembled Live enqueues the offline delivery identity atomically with the recorded result
//      connection replays pending outbox entries and leaves them pending through disconnect
// S6 → first Live dispatch gives the host an envelope and binds the handoff before routing the result
//      recovered callbacks reject old attempt, wrong child, wrong or missing target, and missing envelope
//      VoiceAgent strips the result envelope and FrontedAgent preserves its AnnounceMeta
// S9 → bus writes create/start/result before their observers and keeps one execution identity
//      first Live dispatch gives the host an envelope and binds the handoff before routing the result
//      memory-ledger bus upgrades, hands off and settles by target with one execution identity
// S10 → Live retry resets the terminal projection and ignores old lifecycle, result and delivery
//       old delivery plays first and cannot suppress a new delivery for the same task
//       announce failure retains pending and clear drops only the selected delivery identity
//       production Live settlement records dropped on the same ledger and leaves failed playback pending
// S11 → assembled Live enqueues the offline delivery identity atomically with the recorded result
//       connection passes online AnnounceMeta and task reports through DialogRuntime to playback
//       connection replays pending outbox entries and leaves them pending through disconnect
//       main opens the default ledger and honors empty opt-out in Cascade
//       main recovers history and projects the active attempt before listening without spawning dsh
// S12 → recovered callbacks reject old attempt, wrong child, wrong or missing target, and missing envelope
//       Live cancellation acknowledges the local task without claiming the child stopped
//       assembled Live dispose detaches the host callback and absorbs an in-flight result
//       main recovers history and projects the active attempt before listening without spawning dsh
