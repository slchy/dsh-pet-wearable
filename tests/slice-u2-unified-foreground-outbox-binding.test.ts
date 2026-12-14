import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import {
  InMemoryAnnouncementOutbox,
  SpeechAlreadyClaimedError,
  type AnnouncementOutbox,
  type EnqueueAnnouncementInput,
  type PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import { AnnounceScheduler, type AnnounceItem } from '../src/app/announce-scheduler.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  isAttemptSpeechPending,
  type BackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { BackgroundTaskBus, DEFAULT_NATIVE_SPEECH_FALLBACK_MS } from '../src/background-task-bus.ts';
import { asTurnGen, asTurnNo, type TicketCoordinate } from '../src/causal.ts';
import { CascadeLedgerBridge, wrapCascadeWithLedger } from '../src/pipelines/cascade-ledger-bridge.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { PlaybackDeliveryBinder, type BoundForegroundAnnouncement } from '../src/playback-delivery-binder.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { AgentProvider, AgentReplyView, TurnOutcomeReconciliation } from '../src/providers.ts';
import type { HostSettledEvent } from '../src/session/types.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const PROCESS_EPOCH = 'u2-contract-epoch';
const SPEECH = '核对结果已经整理好了。';

function ticket(no = 1, gen = 0): TicketCoordinate {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

function settlement(
  coordinate: TicketCoordinate,
  overrides: Partial<TurnOutcomeReconciliation> = {},
): TurnOutcomeReconciliation {
  return {
    ticket: coordinate,
    inject: 'none',
    truncated: false,
    endedAtMs: 10_000,
    heardMs: 2_000,
    totalAudioMs: 2_000,
    generationComplete: true,
    ...overrides,
  };
}

function enqueue(
  outbox: AnnouncementOutbox,
  idempotencyKey: string,
): PersistedAnnouncement {
  return outbox.enqueue({
    payload: { speech: SPEECH },
    atMs: 100,
    idempotencyKey,
  });
}

function bound(announceId: string, overrides: Partial<BoundForegroundAnnouncement> = {}): BoundForegroundAnnouncement {
  return { announceId, remainingText: SPEECH, ...overrides };
}

function trackedOutbox(base: AnnouncementOutbox): {
  readonly outbox: AnnouncementOutbox;
  readonly writes: () => number;
  readonly resetWrites: () => void;
} {
  let writeCount = 0;
  const outbox = new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'recordAttempt') {
        return (...args: Parameters<AnnouncementOutbox['recordAttempt']>) => {
          writeCount += 1;
          return target.recordAttempt(...args);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  return {
    outbox,
    writes: () => writeCount,
    resetWrites: () => { writeCount = 0; },
  };
}

function makeInner(reply: AgentProvider['reply'] = async () => ({ text: '', speech: '' })): AgentProvider {
  return { name: 'u2-test-inner', reply };
}

function makeLedger() {
  return new InMemoryBackgroundTaskLedgerV2({ processEpoch: PROCESS_EPOCH, now: () => 100 });
}

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/.*$/gmu, '$1');
}

function createDelegatedTask(
  ledger: BackgroundTaskLedgerV2,
  id: string,
  options: { readonly silent?: boolean } = {},
): AttemptRef {
  const ref = ledger.create({
    taskId: `task-${id}`,
    attemptId: `attempt-${id}`,
    query: `核对 ${id}`,
    source: 'dsh_background',
    silent: options.silent ?? false,
    atMs: 10,
  });
  ledger.start(ref.taskId, ref.attemptId, 20);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'job', asyncTargetId: `job-${id}`, delegated: true,
  }, 30);
  return ref;
}

function completeTask(ledger: BackgroundTaskLedgerV2, ref: AttemptRef): void {
  ledger.recordResult(ref.taskId, ref.attemptId, {
    attemptId: ref.attemptId,
    status: 'completed',
    summary: `核对 ${ref.taskId} 的结果`,
  }, { enqueue: false, atMs: 40 });
}

test('S1 fallbackDsh 在零音频后仍收编原生终局，任务保持可播且不因前台正文绑定', async (t) => {
  const ledger = makeLedger();
  const clock = new VirtualClock();
  const native = { settled: null as ((event: { readonly targetId: string; readonly kind: 'job'; readonly status: 'completed'; readonly detail: string }) => void) | null };
  const reply = {
    text: '哥，我已经让他们去查了，一会儿告诉你。',
    speech: '哥，我已经让他们去查了，一会儿告诉你。',
    asyncDispatched: true,
    asyncTargetId: 'u2-job',
    asyncKind: 'job',
    asyncConsumedInTurn: true,
  } as AgentReplyView;
  const inner: AgentProvider = {
    ...makeInner(async () => reply),
    setNativeSettledHandler(callback) { native.settled = callback as typeof native.settled; },
  };
  const reports: Array<{ readonly speech: string; readonly meta: { readonly announceId?: string } | undefined }> = [];
  const live = new LiveOrchestrator({ inner, ledger, clock, now: () => clock.now() });
  live.setAnnouncer((speech, _emotion, meta) => { reports.push({ speech, meta }); });
  t.after(() => live.dispose());

  const turn: TurnInput = {
    text: '请帮我查一下外部资料',
    no: asTurnNo(1),
    baseCommitSeq: 0 as TurnInput['baseCommitSeq'],
    startedAtMs: 0,
    hasImage: false,
    ticket: { no: asTurnNo(1), gen: asTurnGen(0) },
  };
  const events: EngineEvent[] = [];
  for await (const event of live.toEngine().respond(turn, new AbortController().signal)) events.push(event);
  assert.equal(events.some((event) => event.type === 'done'), true);
  const task = ledger.list().find((entry) => entry.query === '请帮我查一下外部资料');
  assert.ok(task);
  assert.equal(task.silent, false);
  assert.ok(native.settled);
  native.settled({ targetId: 'u2-job', kind: 'job', status: 'completed', detail: '宿主确认的任务结果。' });
  assert.equal(clock.pending, 1);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);

  assert.equal(ledger.outbox.listAll().length, 1);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);
  const pending = ledger.outbox.listPending()[0];
  assert.ok(pending);
  assert.equal(pending.payload.speech, '宿主确认的任务结果。');
  assert.equal(reports[0]?.speech, pending.payload.speech);
  assert.equal(live.shouldSkipBackgroundReport({ announceId: pending.announceId }), false);
});

test('S1 Cascade settleAsync 忽略 asyncConsumedInTurn，retry 静默仅由 input.silent 决定', async () => {
  const ledger = makeLedger();
  const inner = makeInner(async () => ({
    text: '正文已说明委派', speech: '正文已说明委派', asyncDispatched: true,
    asyncTargetId: 'cascade-job', asyncKind: 'job', asyncConsumedInTurn: true,
  } as AgentReplyView));
  const bridge = new CascadeLedgerBridge({ ledger, inner });
  const key = bridge.beginTurn();
  bridge.settleAsync(key, inner.reply('请查一下'), '请查一下');
  await nextTurn();
  const adopted = ledger.list().find((task) => task.query === '请查一下');
  assert.ok(adopted);
  assert.equal(adopted.silent, false);

  const source = withoutComments(readFileSync(new URL('../src/pipelines/cascade-ledger-bridge.ts', import.meta.url), 'utf8'));
  assert.doesNotMatch(source, /value\.asyncConsumedInTurn\b/u);
  assert.doesNotMatch(source, /reply\.asyncConsumedInTurn\b/u);
  const retryStart = source.indexOf('private async dispatchRetry(');
  const retryEnd = source.indexOf('\n  private markRetryUnknown', retryStart);
  assert.notEqual(retryStart, -1);
  assert.notEqual(retryEnd, -1);
  const retryPath = source.slice(retryStart, retryEnd);
  assert.match(retryPath, /silent:\s*input\.silent\s*,/u);
  assert.doesNotMatch(retryPath, /input\.silent\s*\|\|/u);
  bridge.dispose();
});

test('S1 DshSession AskResult 不暴露 asyncConsumedInTurn，即使合法目标本轮已结算', async (t) => {
  const { createFakeSdkHarness } = await import('./helpers/fake-sdk.ts');
  const harness = createFakeSdkHarness(t, { prefix: 'slice-u2-session-' });
  harness.plans.set('正文含目标终局', {
    turn: 1,
    text: '已经核实完成。',
    emit(sdk, sessionId) {
      sdk.event(sessionId, 'subagent/catalog', { childId: 'settled-child' });
      sdk.send({
        method: 'subagent.finished',
        params: {
          parentSessionId: sessionId,
          childSessionId: 'settled-child',
          status: 'completed',
          lastAssistantMessage: '已经核实完成。',
        },
      });
    },
  });
  const result = await harness.session.ask('正文含目标终局');
  assert.deepEqual(result.asyncDispatches, [{
    targetId: 'settled-child', kind: 'continuable_subagent', childId: 'settled-child', parentSessionId: result.sessionId,
  }]);
  assert.equal('asyncConsumedInTurn' in result, false);

  const types = withoutComments(readFileSync(new URL('../src/session/types.ts', import.meta.url), 'utf8'));
  const session = withoutComments(readFileSync(new URL('../src/session.ts', import.meta.url), 'utf8'));
  assert.doesNotMatch(types.slice(types.indexOf('export interface AskResult'), types.indexOf('export interface ImageAttachment')), /asyncConsumedInTurn/u);
  assert.doesNotMatch(session.slice(session.indexOf('async ask('), session.indexOf('\n  /**', session.indexOf('async ask('))), /asyncConsumedInTurn/u);
});

test('S1 委派话术没有前台绑定入口，宿主任务仍由独立播报路径负责', () => {
  const live = withoutComments(readFileSync(new URL('../src/pipelines/live-orchestrator.ts', import.meta.url), 'utf8'));
  const cascade = withoutComments(readFileSync(new URL('../src/pipelines/cascade-ledger-bridge.ts', import.meta.url), 'utf8'));
  assert.doesNotMatch(live, /reply\.asyncConsumedInTurn\b/u);
  assert.doesNotMatch(cascade, /value\.asyncConsumedInTurn\b/u);
  assert.doesNotMatch(cascade, /reply\.asyncConsumedInTurn\b/u);
});

test('S2 bind 以 no:gen 隔离票据、同票合并去重并忽略空白身份', () => {
  const binder = new PlaybackDeliveryBinder();
  binder.bind(ticket(7, 2), [bound('A'), bound('A'), bound('   '), bound('\t')]);
  binder.bind(ticket(7, 2), [bound('B'), bound('A')]);
  binder.bind(ticket(7, 3), [bound('C')]);
  assert.deepEqual(binder.boundIdsFor(ticket(7, 2)), ['A', 'B']);
  assert.deepEqual(binder.boundIdsFor(ticket(7, 3)), ['C']);
});

test('S2 bind 超出 maxTrackedTickets 后按 FIFO 淘汰最旧票据', () => {
  const binder = new PlaybackDeliveryBinder(2);
  binder.bind(ticket(1), [bound('A')]);
  binder.bind(ticket(2), [bound('B')]);
  binder.bind(ticket(3), [bound('C')]);
  assert.deepEqual(binder.boundIdsFor(ticket(1)), []);
  assert.deepEqual(binder.boundIdsFor(ticket(2)), ['B']);
  assert.deepEqual(binder.boundIdsFor(ticket(3)), ['C']);
});

test('S2 settle 单次消费幂等，第二次相同票据不写 Outbox', () => {
  const binder = new PlaybackDeliveryBinder();
  const base = new InMemoryAnnouncementOutbox();
  const announcement = enqueue(base, 'once');
  const spy = trackedOutbox(base);
  binder.bind(ticket(), [bound(announcement.announceId)]);
  const info = settlement(ticket());
  assert.equal(binder.settle(info, spy.outbox).length, 1);
  assert.equal(spy.writes(), 1);
  spy.resetWrites();
  assert.deepEqual(binder.settle(info, spy.outbox), []);
  assert.equal(spy.writes(), 0);
});

test('S2 旧三字段 reconciliation fail-closed 且公告保持 pending', () => {
  const binder = new PlaybackDeliveryBinder();
  const outbox = new InMemoryAnnouncementOutbox();
  const announcement = enqueue(outbox, 'legacy');
  binder.bind(ticket(), [bound(announcement.announceId)]);
  assert.deepEqual(binder.boundIdsFor(ticket()), [announcement.announceId]);
  const legacy = { ticket: ticket(), truncated: false, endedAtMs: 200 } as TurnOutcomeReconciliation;
  assert.deepEqual(binder.settle(legacy, outbox), []);
  assert.equal(outbox.get(announcement.announceId)?.status, 'pending');
});

for (const [label, info] of [
  ['totalAudioMs 为零', settlement(ticket(), { totalAudioMs: 0 })],
  ['heardMs 为零', settlement(ticket(), { heardMs: 0 })],
] as const) {
  test(`S2 ${label} 不记录播放 attempt`, () => {
    const binder = new PlaybackDeliveryBinder();
    const base = new InMemoryAnnouncementOutbox();
    const announcement = enqueue(base, `zero-${label}`);
    const spy = trackedOutbox(base);
    binder.bind(ticket(), [bound(announcement.announceId)]);
    assert.deepEqual(binder.boundIdsFor(ticket()), [announcement.announceId]);
    assert.deepEqual(binder.settle(info, spy.outbox), []);
    assert.equal(spy.writes(), 0);
    assert.equal(base.get(announcement.announceId)?.status, 'pending');
    assert.deepEqual(base.get(announcement.announceId)?.attempts, []);
  });
}

for (const [label, info] of [
  ['truncated', settlement(ticket(), { heardMs: 10, totalAudioMs: 160, truncated: true })],
  ['generation incomplete', settlement(ticket(), { heardMs: 10, totalAudioMs: 160, generationComplete: false })],
  ['early 10/160ms', settlement(ticket(), { heardMs: 10, totalAudioMs: 160 })],
] as const) {
  test(`S2 多公告 ${label} 结算全部保守标记 interrupted`, () => {
    const binder = new PlaybackDeliveryBinder();
    const outbox = new InMemoryAnnouncementOutbox();
    const first = enqueue(outbox, `pair-a-${label}`);
    const second = enqueue(outbox, `pair-b-${label}`);
    binder.bind(ticket(), [bound(first.announceId), bound(second.announceId)]);
    const results = binder.settle(info, outbox);
    assert.deepEqual(results.map((result) => result.announceId), [first.announceId, second.announceId]);
    assert.deepEqual(results.map((result) => result.outcome.kind), ['interrupted', 'interrupted']);
    assert.deepEqual([outbox.get(first.announceId)?.status, outbox.get(second.announceId)?.status], ['pending', 'pending']);
  });
}

test('S2 完整播放让同票多公告都 delivered', () => {
  const binder = new PlaybackDeliveryBinder();
  const outbox = new InMemoryAnnouncementOutbox();
  const first = enqueue(outbox, 'complete-a');
  const second = enqueue(outbox, 'complete-b');
  binder.bind(ticket(), [bound(first.announceId), bound(second.announceId)]);
  const results = binder.settle(settlement(ticket()), outbox);
  assert.deepEqual(results.map((result) => result.outcome.kind), ['spoken', 'spoken']);
  assert.deepEqual([outbox.get(first.announceId)?.status, outbox.get(second.announceId)?.status], ['delivered', 'delivered']);
});

test('S2 已 dismissed 或 delivered 的公告跳过且零新增写入', () => {
  const binder = new PlaybackDeliveryBinder();
  const base = new InMemoryAnnouncementOutbox();
  const dismissed = enqueue(base, 'dismissed');
  const delivered = enqueue(base, 'delivered');
  base.recordAttempt(dismissed.announceId, { kind: 'dismissed', reason: 'user' }, 150);
  base.recordAttempt(delivered.announceId, { kind: 'spoken' }, 160);
  const spy = trackedOutbox(base);
  binder.bind(ticket(), [bound(dismissed.announceId), bound(delivered.announceId)]);
  assert.deepEqual(binder.boundIdsFor(ticket()), [dismissed.announceId, delivered.announceId]);
  assert.deepEqual(binder.settle(settlement(ticket()), spy.outbox), []);
  assert.equal(spy.writes(), 0);
});

test('S2 单条 Outbox 写入异常经 onError 上报且同票其他公告继续结算', () => {
  const binder = new PlaybackDeliveryBinder();
  const base = new InMemoryAnnouncementOutbox();
  const failed = enqueue(base, 'throws');
  const succeeds = enqueue(base, 'continues');
  const errors: Array<[string, unknown]> = [];
  const outbox = new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'recordAttempt') {
        return (announceId: string, ...args: [Parameters<AnnouncementOutbox['recordAttempt']>[1], number?]) => {
          if (announceId === failed.announceId) throw new Error('write failed');
          return target.recordAttempt(announceId, ...args);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  binder.bind(ticket(), [bound(failed.announceId), bound(succeeds.announceId)]);
  const results = binder.settle(settlement(ticket()), outbox, (id, error) => errors.push([id, error]));
  assert.deepEqual(errors.map(([id]) => id), [failed.announceId]);
  assert.deepEqual(results.map((result) => result.announceId), [succeeds.announceId]);
  assert.equal(base.get(succeeds.announceId)?.status, 'delivered');
});

test('S2 clear 与 clearAll 只释放内存绑定，不写 Outbox', () => {
  const binder = new PlaybackDeliveryBinder();
  const base = new InMemoryAnnouncementOutbox();
  const first = enqueue(base, 'clear-one');
  const second = enqueue(base, 'clear-two');
  const spy = trackedOutbox(base);
  binder.bind(ticket(1), [bound(first.announceId)]);
  binder.bind(ticket(2), [bound(second.announceId)]);
  assert.deepEqual(binder.boundIdsFor(ticket(1)), [first.announceId]);
  assert.deepEqual(binder.boundIdsFor(ticket(2)), [second.announceId]);
  binder.clear(ticket(1));
  binder.clearAll();
  assert.equal(spy.writes(), 0);
  assert.deepEqual(binder.boundIdsFor(ticket(1)), []);
  assert.deepEqual(binder.boundIdsFor(ticket(2)), []);
  assert.equal(base.get(first.announceId)?.status, 'pending');
  assert.equal(base.get(second.announceId)?.status, 'pending');
});

function liveSchedulerHarness() {
  const ledger = makeLedger();
  const clock = new VirtualClock();
  const live = new LiveOrchestrator({ inner: makeInner(), ledger, clock, now: () => clock.now() });
  const delivered: AnnounceItem[] = [];
  let floorAvailable = false;
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => floorAvailable,
    speakAnnounce: async (item) => {
      delivered.push(item);
      ledger.outbox.recordAttempt(item.announceId!, { kind: 'spoken' }, clock.now());
      return 'spoken';
    },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    shouldSkipAnnounce: (item) => live.shouldSkipBackgroundReport(item),
    onAnnounceOutcome: (item, outcome) => ledger.outbox.recordAttempt(item.announceId!, outcome, clock.now()),
    log: () => {},
  });
  live.setAnnouncer((speech, emotion, meta) => scheduler.enqueue({
    speech,
    ...(emotion === undefined ? {} : { emotion }),
    ...(meta?.announceId === undefined ? {} : { announceId: meta.announceId }),
    ...(meta?.sourceRefs === undefined ? {} : { sourceRefs: meta.sourceRefs }),
  }));
  return {
    ledger,
    live,
    scheduler,
    delivered,
    setFloorAvailable(value: boolean) { floorAvailable = value; },
  };
}

async function enqueueLiveForeground(
  harness: ReturnType<typeof liveSchedulerHarness>,
  coordinate: TicketCoordinate,
  idempotencyKey: string,
  opts: { readonly spokenText?: string; readonly explicitPause?: boolean } = {},
): Promise<PersistedAnnouncement> {
  const input: EnqueueAnnouncementInput = {
    payload: { speech: SPEECH },
    idempotencyKey,
    atMs: 100,
  };
  const first = harness.live.enqueueAndBindForegroundAnnouncement(coordinate, input, opts);
  const duplicate = harness.live.enqueueAndBindForegroundAnnouncement(coordinate, input, opts);
  assert.equal(duplicate.announceId, first.announceId);
  assert.equal(harness.ledger.outbox.listAll().length, 1);
  return first;
}

test('S3 Live enqueue 幂等写入 Outbox 并把 pending 公告投影到当前 AnnounceScheduler', async (t) => {
  const harness = liveSchedulerHarness();
  t.after(() => { harness.scheduler.dispose(); harness.live.dispose(); });
  const announcement = await enqueueLiveForeground(harness, ticket(), 'live-idempotent');
  assert.equal(announcement.status, 'pending');
  assert.equal(harness.scheduler.pendingCount, 1);
  harness.setFloorAvailable(true);
  await harness.scheduler.flush();
  assert.equal(harness.delivered.length, 1);
  assert.equal(harness.delivered[0]?.announceId, announcement.announceId);
  assert.equal(harness.ledger.outbox.get(announcement.announceId)?.status, 'delivered');
});

test('S3 Live 完整前台播放结算为 delivered，scheduler 跳过且不重复播报', async (t) => {
  const harness = liveSchedulerHarness();
  t.after(() => { harness.scheduler.dispose(); harness.live.dispose(); });
  const announcement = await enqueueLiveForeground(harness, ticket(), 'live-complete');
  harness.live.reconcileTurnOutcome(settlement(ticket()));
  assert.equal(harness.ledger.outbox.get(announcement.announceId)?.status, 'delivered');
  assert.equal(harness.live.shouldSkipBackgroundReport({ announceId: announcement.announceId }), true);
  harness.setFloorAvailable(true);
  await harness.scheduler.flush();
  assert.equal(harness.delivered.length, 0);
});

for (const [label, overrides] of [
  ['零音频', { heardMs: 0, totalAudioMs: 0 }],
  ['10/160ms 早段打断', { heardMs: 10, totalAudioMs: 160 }],
  ['生成未完成', { heardMs: 10, totalAudioMs: 160, generationComplete: false }],
] as const) {
  test(`S3 Live ${label} 保持 pending 并在当前连接空窗补播`, async (t) => {
    const harness = liveSchedulerHarness();
    t.after(() => { harness.scheduler.dispose(); harness.live.dispose(); });
    const coordinate = ticket();
    const announcement = await enqueueLiveForeground(harness, coordinate, `live-pending-${label}`);
    harness.live.reconcileTurnOutcome(settlement(coordinate, overrides));
    assert.equal(harness.ledger.outbox.get(announcement.announceId)?.status, 'pending');
    assert.equal(harness.live.shouldSkipBackgroundReport({ announceId: announcement.announceId }), false);
    harness.setFloorAvailable(true);
    await harness.scheduler.flush();
    assert.equal(harness.delivered.length, 1);
    assert.equal(harness.delivered[0]?.announceId, announcement.announceId);
    assert.equal(harness.ledger.outbox.get(announcement.announceId)?.status, 'delivered');
  });
}

for (const [label, info, opts] of [
  ['实质打断', { heardMs: 6_000, totalAudioMs: 10_000 }, {}],
  ['显式暂停', { heardMs: 10, totalAudioMs: 160 }, { explicitPause: true }],
] as const) {
  test(`S3 Live ${label} 生成 partially_delivered 与 partialNotes`, async (t) => {
    const harness = liveSchedulerHarness();
    t.after(() => { harness.scheduler.dispose(); harness.live.dispose(); });
    const coordinate = ticket();
    const announcement = await enqueueLiveForeground(harness, coordinate, `live-partial-${label}`, opts);
    harness.live.reconcileTurnOutcome(settlement(coordinate, info));
    assert.equal(harness.ledger.outbox.get(announcement.announceId)?.status, 'partially_delivered');
    assert.equal(harness.live.shouldSkipBackgroundReport({ announceId: announcement.announceId }), true);
    assert.equal(harness.ledger.outbox.listPartialNotes().some((entry) => entry.announceId === announcement.announceId), true);
  });
}

test('S3 Live dispose 清理未结算票据且不写 WAL，公告保持 pending', async () => {
  const ledger = makeLedger();
  const live = new LiveOrchestrator({ inner: makeInner(), ledger });
  const announcement = live.enqueueAndBindForegroundAnnouncement(ticket(), {
    payload: { speech: SPEECH }, atMs: 100,
  });
  const beforeDispose = ledger.ledgerSeq;
  live.dispose();
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'pending');
  assert.deepEqual(live.reconcileTurnOutcome(settlement(ticket())), undefined);
  assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'pending');
});

test('S3 DialogRuntime 将 PlaybackSettlement 七字段完整透传到 agent reconciliation', () => {
  const dialog = readFileSync(new URL('../src/app/dialog.ts', import.meta.url), 'utf8');
  const start = dialog.indexOf('options.agent.reconcileTurnOutcome?.({');
  assert.notEqual(start, -1);
  const end = dialog.indexOf('\n        });', start);
  assert.notEqual(end, -1);
  const reconciliation = dialog.slice(start, end);
  for (const field of ['ticket:', 'inject:', 'heardMs:', 'totalAudioMs:', 'truncated:', 'generationComplete:', 'endedAtMs:']) {
    assert.match(reconciliation, new RegExp(`\\b${field.replace(':', '')}:`));
  }
});

test('S4 Cascade enqueue 投影 announcer 并绑定票据，wrap 同时结算 inner 与 bridge', () => {
  const ledger = makeLedger();
  let announced = 0;
  let innerSettlements = 0;
  const inner: AgentProvider = {
    ...makeInner(),
    reconcileTurnOutcome() { innerSettlements += 1; },
  };
  const bridge = new CascadeLedgerBridge({ ledger, inner });
  bridge.setAnnouncer(() => { announced += 1; });
  const announcement = bridge.enqueueAndBindForegroundAnnouncement(ticket(), {
    payload: { speech: SPEECH }, idempotencyKey: 'cascade-foreground', atMs: 100,
  });
  assert.equal(announced, 1);
  assert.equal(announcement.status, 'pending');
  const wrapped = wrapCascadeWithLedger(inner, bridge);
  wrapped.reconcileTurnOutcome?.(settlement(ticket()));
  assert.equal(innerSettlements, 1);
  assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'delivered');
  assert.equal(bridge.shouldSkipAnnounce({ announceId: announcement.announceId }), true);
  bridge.dispose();
});

test('S4 Cascade dispose 清空绑定且不写 WAL', () => {
  const ledger = makeLedger();
  const inner = makeInner();
  const bridge = new CascadeLedgerBridge({ ledger, inner });
  const announcement = bridge.enqueueAndBindForegroundAnnouncement(ticket(), {
    payload: { speech: SPEECH }, atMs: 100,
  });
  const beforeDispose = ledger.ledgerSeq;
  bridge.dispose();
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'pending');
  assert.deepEqual(bridge.reconcileTurnOutcome(settlement(ticket())), []);
});

const outcomes = [
  { name: '零音频', info: { heardMs: 0, totalAudioMs: 0 }, status: 'pending' },
  { name: '早段打断', info: { heardMs: 10, totalAudioMs: 160 }, status: 'pending' },
  { name: '实质打断', info: { heardMs: 6_000, totalAudioMs: 10_000 }, status: 'partially_delivered' },
  { name: '完整播放', info: { heardMs: 2_000, totalAudioMs: 2_000 }, status: 'delivered' },
] as const;

const arrivalOrders = [
  '任务完成后入公告再播放',
  '先入公告再完成任务并播放',
  '先入公告和播放后任务完成',
] as const;

for (const order of arrivalOrders) {
  for (const outcome of outcomes) {
    test(`S5 InMemoryBackgroundTaskLedgerV2 ${order} × ${outcome.name}`, () => {
      const ledger = makeLedger();
      const coordinate = ticket();
      const binder = new PlaybackDeliveryBinder();
      const ref = createDelegatedTask(ledger, `${order}-${outcome.name}`);
      const input: EnqueueAnnouncementInput = {
        sourceRefs: [ref],
        payload: { speech: SPEECH },
        idempotencyKey: 'u2-matrix-same-key',
        atMs: 50,
      };
      let announcement: PersistedAnnouncement | undefined;
      const enterAnnouncement = (): void => {
        const first = ledger.outbox.enqueue(input);
        const duplicate = ledger.outbox.enqueue(input);
        assert.equal(duplicate.announceId, first.announceId);
        assert.equal(ledger.outbox.listAll().length, 1);
        announcement = first;
        binder.bind(coordinate, [bound(first.announceId)]);
      };
      const complete = (): void => completeTask(ledger, ref);
      const reconcile = (): void => {
        const results = binder.settle(settlement(coordinate, outcome.info), ledger.outbox);
        assert.ok(announcement);
        const persisted = ledger.outbox.get(announcement.announceId);
        assert.equal(persisted?.status, outcome.status);
        if (outcome.name === '零音频') {
          assert.deepEqual(persisted?.attempts, []);
          assert.deepEqual(results, []);
        } else if (outcome.name === '完整播放') {
          assert.deepEqual(results.map((result) => result.outcome.kind), ['spoken']);
          assert.deepEqual(persisted?.attempts.map((attempt) => attempt.outcome.kind), ['spoken']);
        } else {
          assert.deepEqual(results.map((result) => result.outcome.kind), ['interrupted']);
          assert.deepEqual(persisted?.attempts.map((attempt) => attempt.outcome.kind), ['interrupted']);
        }
      };

      if (order === '任务完成后入公告再播放') {
        complete();
        enterAnnouncement();
        reconcile();
      } else if (order === '先入公告再完成任务并播放') {
        enterAnnouncement();
        complete();
        reconcile();
      } else {
        enterAnnouncement();
        reconcile();
        complete();
      }
      assert.equal(ledger.outbox.listAll().length, 1);
      assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'completed');
    });
  }
}

test('S6 Live L2 后台移交及离线终局不依赖前台票据绑定，照常写 Outbox Phase A', async (t) => {
  const ledger = makeLedger();
  const clock = new VirtualClock();
  const reports: string[] = [];
  const native = { settled: null as ((event: HostSettledEvent) => void) | null };
  const inner: AgentProvider = {
    ...makeInner(async () => ({
      text: '', speech: '', asyncDispatched: true,
      asyncTargetId: 'l2-job', asyncKind: 'job', asyncConsumedInTurn: true,
    } as AgentReplyView)),
    setNativeSettledHandler(callback) { native.settled = callback; },
  };
  const live = new LiveOrchestrator({ inner, ledger, clock, now: () => clock.now() });
  live.setAnnouncer((speech) => { reports.push(speech); });
  t.after(() => live.dispose());
  const bus = Reflect.get(live, 'bus') as BackgroundTaskBus;
  assert.ok(bus instanceof BackgroundTaskBus);
  const handle = bus.dispatch({ query: 'L2 后台核对', source: 'tool_call', turnNo: 90 });
  assert.equal(handle.accepted, true);
  for (let index = 0; index < 8; index += 1) await nextTurn();
  assert.equal(ledger.get(handle.taskId)?.attempts[0]?.state, 'running');
  assert.equal(ledger.get(handle.taskId)?.attempts[0]?.binding?.asyncTargetId, 'l2-job');
  assert.equal(ledger.get(handle.taskId)?.silent, false);
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.ok(native.settled);
  native.settled({ targetId: 'l2-job', kind: 'job', status: 'completed', detail: 'L2 离线结算结果。' });
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, 'L2 离线结算结果。');
  assert.deepEqual(reports, ['L2 离线结算结果。']);
  assert.equal(handle.taskId, ledger.outbox.listPending()[0]?.sourceRefs[0]?.taskId);
});

test('S6 C1.1 pending predicate、requireUnclaimed 与 INV-4 必留继续成立', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-u2-c11-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
    processEpoch: PROCESS_EPOCH,
    now: () => 100,
  });
  t.after(() => { ledger.close(); rmSync(directory, { recursive: true, force: true }); });
  const ref = createDelegatedTask(ledger, 'c11');
  completeTask(ledger, ref);
  const task = ledger.get(ref.taskId);
  assert.ok(task);
  const attempt = task.attempts.find((entry) => entry.attemptId === ref.attemptId);
  assert.ok(attempt);
  assert.equal(isAttemptSpeechPending(task, attempt, ledger.processEpoch), true);

  const beforeClaim = ledger.ledgerSeq;
  assert.equal(ledger.claimAttemptSpeech(ref.taskId, ref.attemptId, 50), true);
  assert.equal(ledger.ledgerSeq, beforeClaim + 1);
  assert.equal(isAttemptSpeechPending(ledger.get(ref.taskId)!, ledger.get(ref.taskId)!.attempts[0]!, ledger.processEpoch), false);
  const beforeReject = ledger.ledgerSeq;
  assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [ref], payload: { speech: SPEECH }, requireUnclaimed: true, atMs: 60,
  }), SpeechAlreadyClaimedError);
  assert.equal(ledger.ledgerSeq, beforeReject);

  const retainedRef = createDelegatedTask(ledger, 'inv4');
  completeTask(ledger, retainedRef);
  const compacted = ledger.compact?.({ retainCompletedTasks: 0, retainContinuableRefs: 0, atMs: 70 });
  assert.ok(compacted);
  assert.equal(compacted.tasksAfter >= 1, true);
  assert.equal(ledger.get(retainedRef.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(isAttemptSpeechPending(
    ledger.get(retainedRef.taskId)!, ledger.get(retainedRef.taskId)!.attempts[0]!, ledger.processEpoch,
  ), true);
});
