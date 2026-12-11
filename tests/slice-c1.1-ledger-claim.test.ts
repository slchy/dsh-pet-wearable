import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  AnnouncementIdempotencyConflictError,
  InMemoryAnnouncementOutbox,
  OutboxTransitionError,
  SpeechAlreadyClaimedError,
  type AnnouncementOutbox,
  type EnqueueAnnouncementInput,
  type PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import { AnnounceScheduler, type AnnounceItem } from '../src/app/announce-scheduler.ts';
import { BackgroundTaskBus, DEFAULT_NATIVE_SPEECH_FALLBACK_MS } from '../src/background-task-bus.ts';
import * as ledgerModule from '../src/background-task-ledger-v2.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
  type LedgerV2Event,
  type LedgerV2PayloadByType,
  type PersistedAttemptV2,
  type PersistedBackgroundTaskV2,
  type RecordResultV2Options,
} from '../src/background-task-ledger-v2.ts';
import {
  findAwaitingSpeechCandidates,
  isAttemptAwaitingSpeech,
} from '../src/ledger-spontaneous-bridge.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AnnounceMeta, BackgroundTaskReport } from '../src/providers.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const EPOCH = 'epoch-c1.1';
const BATCH_SPEECH = '甲号核实完成。乙号核实完成。';
const BC_BATCH_SPEECH = '乙号核实完成。丙号核实完成。';

interface BoundTask {
  readonly ref: AttemptRef;
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
}

function openFile(t: TestContext, processEpoch = EPOCH): FileBackgroundTaskLedgerV2 {
  const directory = mkdtempSync(join(tmpdir(), 'slice-c1.1-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return reopen(t, join(directory, 'ledger.jsonl'), processEpoch);
}

function reopen(t: TestContext, file: string, processEpoch = EPOCH): FileBackgroundTaskLedgerV2 {
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch, now: () => 100 });
  t.after(() => ledger.close());
  return ledger;
}

function boundTask(
  ledger: BackgroundTaskLedgerV2,
  id = 'one',
  options: { readonly silent?: boolean; readonly kind?: BoundTask['kind'] } = {},
): BoundTask {
  const kind = options.kind ?? 'job';
  const ref = ledger.create({
    taskId: `task-${id}`,
    attemptId: `attempt-${id}`,
    query: `核实 ${id}`,
    source: 'dsh_background',
    silent: options.silent ?? false,
  });
  const targetId = `target-${id}`;
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind,
    asyncTargetId: targetId,
    delegated: true,
    ...(kind === 'continuable_subagent'
      ? { childId: targetId, parentSessionId: 'parent-c1.1', dshSessionId: 'parent-c1.1' }
      : {}),
  });
  return { ref, targetId, kind };
}

function phaseA(
  ledger: BackgroundTaskLedgerV2,
  id = 'one',
  options: {
    readonly silent?: boolean;
    readonly kind?: BoundTask['kind'];
    readonly status?: 'completed' | 'failed';
    readonly summary?: string;
  } = {},
): BoundTask {
  const task = boundTask(ledger, id, options);
  ledger.recordResult(task.ref.taskId, task.ref.attemptId, {
    attemptId: task.ref.attemptId,
    status: options.status ?? 'completed',
    summary: options.summary ?? `核实 ${id} 的结果`,
  }, { enqueue: false });
  return task;
}

function attempt(ledger: BackgroundTaskLedgerV2, ref: AttemptRef): PersistedAttemptV2 {
  const entry = ledger.get(ref.taskId)?.attempts.find((value) => value.attemptId === ref.attemptId);
  assert.ok(entry, `attempt ${ref.taskId}:${ref.attemptId} exists`);
  return entry;
}

function journal(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8').trimEnd().split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function assertWrites<T>(
  ledger: BackgroundTaskLedgerV2,
  types: readonly string[],
  action: () => T,
): T {
  const before = ledger.ledgerSeq;
  const events: LedgerV2Event[] = [];
  const unsubscribe = ledger.subscribe((batch) => events.push(...batch));
  let result: T;
  try {
    result = action();
  } finally {
    unsubscribe();
  }
  assert.equal(ledger.ledgerSeq - before, types.length, 'ledgerSeq increment');
  assert.deepEqual(events.map((event) => event.type), types, 'committed event types');
  return result;
}

function compactToZero(ledger: FileBackgroundTaskLedgerV2): void {
  const before = ledger.ledgerSeq;
  ledger.compact({ retainCompletedTasks: 0, retainContinuableRefs: 0, atMs: 200 });
  assert.equal(ledger.ledgerSeq - before, 1);
  assert.deepEqual(journal(ledger.file).map((event) => event['type']), ['ledger.snapshot']);
}

function assertAnnouncement(
  entry: PersistedAnnouncement | undefined,
  refs: readonly AttemptRef[],
  speech: string,
): asserts entry is PersistedAnnouncement {
  assert.ok(entry);
  assert.deepEqual(entry.sourceRefs, refs);
  assert.equal(entry.payload.speech, speech);
}

function enqueue(ledger: BackgroundTaskLedgerV2, ref: AttemptRef, speech: string): PersistedAnnouncement {
  const entry = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [ref], payload: { speech }, atMs: 100,
  }));
  assertAnnouncement(entry, [ref], speech);
  return entry;
}

function callbackMeta(task: BoundTask): AnnounceMeta {
  return { targetId: task.targetId, status: 'completed' };
}

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function pendingPredicate(): (
  task: PersistedBackgroundTaskV2,
  entry: PersistedAttemptV2,
  epoch: string,
  options?: { readonly includeSilent?: boolean },
) => boolean {
  const exported = Reflect.get(ledgerModule, 'isAttemptSpeechPending');
  assert.equal(typeof exported, 'function', 'missing export isAttemptSpeechPending');
  return exported;
}

/** report 在总线回调计数，deliver 在真实调度器的播放端口计数。 */
function busHarness(t: TestContext, ledger: BackgroundTaskLedgerV2, clock: VirtualClock) {
  const reports: BackgroundTaskReport[] = [];
  const deliveries: AnnounceItem[] = [];
  const logs: string[] = [];
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    speakAnnounce: async (item) => { deliveries.push(item); return 'spoken'; },
    speakCanned: async (speech) => { deliveries.push({ speech }); },
    emitAnnounceText: () => {},
    log: (line) => logs.push(line),
  });
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    now: () => clock.now(),
    nativeSpeechFallbackMs: DEFAULT_NATIVE_SPEECH_FALLBACK_MS,
    runner: { async execute() { throw new Error('unexpected queued execution'); } },
    onReport: (report) => {
      reports.push(report);
      scheduler.enqueue({
        speech: report.verbatim ?? report.summary,
        announceId: report.announceId,
        sourceRefs: report.sourceRefs,
        taskId: report.taskId,
        attemptId: report.attemptId,
      });
    },
    log: (line) => logs.push(line),
  });
  t.after(() => { bus.dispose(); scheduler.dispose(); });
  return { bus, reports, deliveries, logs };
}

function withEnqueue(
  ledger: BackgroundTaskLedgerV2,
  intercept: (input: EnqueueAnnouncementInput, outbox: AnnouncementOutbox) => PersistedAnnouncement,
): BackgroundTaskLedgerV2 {
  const outbox = new Proxy(ledger.outbox, {
    get(target, property) {
      if (property === 'enqueue') return (input: EnqueueAnnouncementInput) => intercept(input, target);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(ledger, {
    get(target, property) {
      if (property === 'outbox') return outbox;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function assertWalSince(ledger: FileBackgroundTaskLedgerV2, before: number, types: readonly string[]): void {
  assert.equal(ledger.ledgerSeq - before, types.length, 'ledgerSeq increment');
  assert.deepEqual(journal(ledger.file).filter((event) => Number(event['ledgerSeq']) >= before)
    .map((event) => event['type']), types, 'persisted event types');
}

function adoptRunning(bus: BackgroundTaskBus, ledger: BackgroundTaskLedgerV2, id: string) {
  const ref = { taskId: `task-${id}`, attemptId: `attempt-${id}` };
  const targetId = `target-${id}`;
  const handle = bus.adoptDispatched({ query: `核实 ${id}`, source: 'dsh_background' }, {
    ...ref, asyncTargetId: targetId, asyncKind: 'job',
  });
  assert.equal(handle.taskId, ref.taskId);
  assert.equal(handle.attemptId, ref.attemptId);
  assert.equal(handle.state(), 'running');
  assert.equal(attempt(ledger, ref).state, 'running');
  assert.equal(attempt(ledger, ref).processEpoch, EPOCH);
  return { ref, targetId, kind: 'job' as const, handle };
}

function assertBatchOutput(
  ledger: BackgroundTaskLedgerV2,
  reports: readonly BackgroundTaskReport[],
  deliveries: readonly AnnounceItem[],
  refs: readonly AttemptRef[],
  speech: string,
): void {
  const announcements = ledger.outbox.listAll();
  assert.deepEqual(announcements.map((entry) => ({ sourceRefs: entry.sourceRefs, speech: entry.payload.speech })),
    [{ sourceRefs: refs, speech }], 'every announcement carries the batch refs and full speech exactly once');
  assert.equal(announcements.length, 1, 'one batch announcement');
  const announcement = announcements[0];
  assertAnnouncement(announcement, refs, speech);
  assert.equal(reports.length, 1, 'one report');
  assert.deepEqual(reports[0]?.sourceRefs, refs);
  assert.equal(reports[0]?.verbatim ?? reports[0]?.summary, speech);
  assert.equal(reports[0]?.announceId, announcement.announceId);
  assert.equal(deliveries.length, 1, 'one delivery');
  assert.deepEqual(deliveries[0]?.sourceRefs, refs);
  assert.equal(deliveries[0]?.speech, speech);
  assert.equal(deliveries[0]?.announceId, announcement.announceId);
}

function batchFallbackHarness(
  t: TestContext,
  options: { readonly rejectEnqueues?: number; readonly nativeB?: boolean } = {},
) {
  const ledger = openFile(t);
  const clock = new VirtualClock();
  const enqueueInputs: EnqueueAnnouncementInput[] = [];
  const bRef = { taskId: 'task-b', attemptId: 'attempt-b' };
  const wrapped = withEnqueue(ledger, (input, outbox) => {
    if (input.requireUnclaimed === true) {
      enqueueInputs.push(structuredClone(input));
      if (enqueueInputs.length <= (options.rejectEnqueues ?? 1)) {
        throw new SpeechAlreadyClaimedError(bRef);
      }
    }
    return outbox.enqueue(input);
  });
  const harness = busHarness(t, wrapped, clock);
  const b = adoptRunning(harness.bus, ledger, 'b');
  const c = adoptRunning(harness.bus, ledger, 'c');
  assert.equal(clock.pending, 0);
  if (options.nativeB) {
    assert.equal(assertWrites(ledger, ['attempt.result'], () => harness.bus.settleNativeExecution({
      targetId: b.targetId, kind: b.kind, status: 'completed', detail: '乙号原生核实完成。',
    })), true);
    assert.equal(attempt(ledger, b.ref).result?.speech, undefined);
    assert.equal(isAttemptAwaitingSpeech(ledger, b.ref), true);
    assert.equal(clock.pending, 1, 'native Phase A already has a fallback timer');
  }
  const meta: AnnounceMeta = { evidences: [
    { targetId: b.targetId, kind: b.kind, status: 'completed' },
    { targetId: c.targetId, kind: c.kind, status: 'completed' },
  ] };
  const phaseAWrites = options.nativeB ? ['attempt.result'] : ['attempt.result', 'attempt.result'];
  return { ...harness, ledger, clock, b, c, meta, phaseAWrites, enqueueInputs };
}

test('T1 compact 与 bridge 使用同一个 isAttemptSpeechPending 导出', () => {
  pendingPredicate();
  assert.equal(Reflect.has(ledgerModule, 'isUnclaimedSpeechObligation'), false);
  const ledgerSource = readFileSync(new URL('../src/background-task-ledger-v2.ts', import.meta.url), 'utf8');
  const bridgeSource = readFileSync(new URL('../src/ledger-spontaneous-bridge.ts', import.meta.url), 'utf8');
  assert.match(ledgerSource.slice(ledgerSource.indexOf('  compact(options?')), /\bisAttemptSpeechPending\s*\(/);
  assert.match(bridgeSource, /\bisAttemptSpeechPending\s*\(/);
});

test('T1 共享纯谓词逐项单变量对照，includeSilent 仅放行静默条件', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: EPOCH });
  const source = phaseA(ledger);
  const task = ledger.get(source.ref.taskId)!;
  const entry = attempt(ledger, source.ref);
  const pending = pendingPredicate();
  const before = structuredClone({ task, entry });
  assert.equal(pending(task, entry, EPOCH), true);
  assert.equal(pending(task, { ...entry, state: 'failed', result: { ...entry.result!, status: 'failed' } }, EPOCH), true);
  const controls: ReadonlyArray<readonly [string, PersistedBackgroundTaskV2, PersistedAttemptV2]> = [
    ['activeAttemptId', { ...task, activeAttemptId: 'another-attempt' }, entry],
    ['supersededBy', task, { ...entry, supersededBy: 'another-attempt' }],
    ['delegated', task, { ...entry, binding: { ...entry.binding!, delegated: false } }],
    ['asyncTargetId', task, { ...entry, binding: { ...entry.binding!, asyncTargetId: '' } }],
    ['binding', task, { ...entry, binding: undefined }],
    ['state', task, { ...entry, state: 'running' }],
    ['result', task, { ...entry, result: undefined }],
    ['result.speech', task, { ...entry, result: { ...entry.result!, speech: '已念正文' } }],
    ['speechEnqueued', task, { ...entry, speechEnqueued: true }],
    ['silent', { ...task, silent: true }, entry],
  ];
  for (const [name, controlTask, controlAttempt] of controls) {
    assert.equal(pending(controlTask, controlAttempt, EPOCH), false, name);
    assert.equal(pending(controlTask, controlAttempt, EPOCH, { includeSilent: true }), name === 'silent', name);
  }
  assert.deepEqual({ task, entry }, before, 'pure predicate preserves its inputs');
});

for (const kind of ['job', 'continuable_subagent'] as const) {
  test(`T1 T-C1-8 INV-4 ${kind} 未认领 Phase A 不受零限额裁剪，Phase B 只交付一次`, async (t) => {
    const ledger = openFile(t);
    const source = phaseA(ledger, 'one', { kind });
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), true);
    compactToZero(ledger);
    assert.ok(ledger.get(source.ref.taskId));
    assert.deepEqual(findAwaitingSpeechCandidates(ledger).map((entry) => entry.taskId), [source.ref.taskId]);
    const clock = new VirtualClock();
    const { bus, reports, deliveries } = busHarness(t, ledger, clock);
    const speech = '压缩后到达的核实正文。';
    assertWrites(ledger, ['announce.enqueued'], () => {
      bus.ingestExternalAnnouncement(speech, undefined, undefined, source.targetId, callbackMeta(source));
    });
    await clock.drain();
    assert.equal(ledger.outbox.listAll().length, 1);
    assertAnnouncement(ledger.outbox.listAll()[0], [source.ref], speech);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0]?.sourceRefs, [source.ref]);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]?.speech, speech);
    assertWrites(ledger, [], () => {
      bus.ingestExternalAnnouncement(speech, undefined, undefined, source.targetId, callbackMeta(source));
    });
    await clock.runUntil(2501);
    assert.equal(reports.length, 1);
    assert.equal(deliveries.length, 1);
  });
}

for (const control of ['claimed', 'silent', 'superseded'] as const) {
  test(`T1 T-C1-8 同代次单变量对照 ${control} 可被零限额压缩裁剪`, (t) => {
    const ledger = openFile(t);
    const source = phaseA(ledger, 'one', { silent: control === 'silent' });
    if (control === 'claimed') {
      assertWrites(ledger, ['attempt.speech_claimed'], () => {
        assert.equal(ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 110), true);
      });
    }
    if (control === 'superseded') {
      const replacement = ledger.retry(source.ref.taskId, 'replace attempt');
      ledger.start(replacement.taskId, replacement.attemptId);
      ledger.recordResult(replacement.taskId, replacement.attemptId, {
        attemptId: replacement.attemptId,
        status: 'completed',
        summary: '新尝试已在前台说完',
        speech: '新尝试已在前台说完',
      }, { enqueue: false });
      assert.ok(attempt(ledger, source.ref).supersededBy);
    }
    assert.equal(attempt(ledger, source.ref).processEpoch, EPOCH);
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false);
    if (control === 'silent') {
      assert.equal(isAttemptAwaitingSpeech(ledger, source.ref, { includeSilent: true }), true);
    }
    compactToZero(ledger);
    assert.equal(ledger.get(source.ref.taskId), undefined);
    assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
    assert.deepEqual(ledger.outbox.listAll(), []);
  });
}

for (const silent of [false, true]) {
  test(`T1/D1a 同代次单变量 ${silent ? '静默 Phase A 可裁剪' : '非静默 Phase A 必留'}，bridge 显式查询可见`, (t) => {
    const ledger = openFile(t);
    const source = phaseA(ledger, 'one', { silent });
    const task = ledger.get(source.ref.taskId)!;
    const entry = attempt(ledger, source.ref);
    const pending = pendingPredicate();
    assert.equal(entry.processEpoch, EPOCH);
    assert.equal(entry.speechEnqueued, undefined);
    assert.equal(entry.result?.speech, undefined);
    assert.equal(pending(task, entry, EPOCH), !silent);
    assert.equal(pending(task, entry, EPOCH, { includeSilent: false }), !silent);
    assert.equal(pending(task, entry, EPOCH, { includeSilent: true }), true);
    assert.deepEqual(findAwaitingSpeechCandidates(ledger).map(({ taskId, attemptId }) => ({ taskId, attemptId })),
      silent ? [] : [source.ref]);
    assert.deepEqual(findAwaitingSpeechCandidates(ledger, { includeSilent: true })
      .map(({ taskId, attemptId }) => ({ taskId, attemptId })), [source.ref]);
    compactToZero(ledger);
    assert.equal(ledger.get(source.ref.taskId) !== undefined, !silent);
    assert.deepEqual(findAwaitingSpeechCandidates(ledger, { includeSilent: true })
      .map(({ taskId, attemptId }) => ({ taskId, attemptId })), silent ? [] : [source.ref]);
    assert.deepEqual(ledger.outbox.listAll(), []);
  });
}

test('T1 INV-5 旧代次对照单列，同一 Phase A 重开后无候选且可被裁剪', (t) => {
  const original = openFile(t);
  const source = phaseA(original);
  assert.equal(isAttemptAwaitingSpeech(original, source.ref), true);
  original.close();
  const ledger = reopen(t, original.file, 'epoch-c1.1-new');
  assert.equal(attempt(ledger, source.ref).processEpoch, EPOCH);
  assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
  compactToZero(ledger);
  assert.equal(ledger.get(source.ref.taskId), undefined);
});

test('T2 claimAttemptSpeech 首次单事件、重复零 WAL，同代次回放与压缩后硬闸保持', (t) => {
  let ledger = openFile(t);
  const source = phaseA(ledger);
  const before = ledger.ledgerSeq;
  assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 123)), true);
  const event = journal(ledger.file).filter((entry) => Number(entry['ledgerSeq']) >= before)[0]!;
  assert.equal(event['type'], 'attempt.speech_claimed');
  assert.equal(event['taskId'], source.ref.taskId);
  assert.equal(event['attemptId'], source.ref.attemptId);
  assert.equal(event['processEpoch'], EPOCH);
  assert.deepEqual(event['payload'], { atMs: 123 });
  assert.equal(assertWrites(ledger, [], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 124)), false);
  assert.deepEqual(ledger.outbox.listAll(), []);
  ledger.close();
  ledger = reopen(t, ledger.file);
  assert.equal(attempt(ledger, source.ref).speechEnqueued, true);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
  const beforeCompact = ledger.ledgerSeq;
  ledger.compact({ retainCompletedTasks: 1, retainContinuableRefs: 0, atMs: 200 });
  assert.equal(ledger.ledgerSeq - beforeCompact, 1);
  assert.deepEqual(journal(ledger.file).map((entry) => entry['type']), ['ledger.snapshot']);
  ledger.close();
  ledger = reopen(t, ledger.file);
  assert.equal(attempt(ledger, source.ref).speechEnqueued, true);
  assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
  const outboxBefore = ledger.outbox.listAll();
  assertWrites(ledger, [], () => assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '重复 Phase B' }, requireUnclaimed: true,
  }), SpeechAlreadyClaimedError));
  assert.deepEqual(ledger.outbox.listAll(), outboxBefore);
  assert.equal(assertWrites(ledger, [], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId)), false);
});

for (const storage of ['memory', 'file'] as const) {
  test(`T3 ${storage} running 认领不改执行状态，迟到 Phase A 不候选`, (t) => {
    const ledger = storage === 'file'
      ? openFile(t)
      : new InMemoryBackgroundTaskLedgerV2({ processEpoch: EPOCH, now: () => 100 });
    const source = boundTask(ledger);
    const before = attempt(ledger, source.ref);
    assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
      ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId)), true);
    assert.deepEqual(attempt(ledger, source.ref), { ...before, speechEnqueued: true });
    assert.equal(ledger.get(source.ref.taskId)?.activeAttemptId, source.ref.attemptId);
    if (storage === 'file') assert.deepEqual(journal(ledger.file).at(-1)?.['payload'], { atMs: 100 });
    assertWrites(ledger, ['attempt.result'], () => ledger.recordResult(source.ref.taskId, source.ref.attemptId, {
      attemptId: source.ref.attemptId, status: 'completed', summary: '迟到的结果',
    }, { enqueue: false }));
    assert.equal(attempt(ledger, source.ref).speechEnqueued, true);
    assert.equal(attempt(ledger, source.ref).result?.speech, undefined);
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false);
    assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
    if (ledger instanceof FileBackgroundTaskLedgerV2) {
      compactToZero(ledger);
      assert.equal(ledger.get(source.ref.taskId), undefined);
    }
  });
}

test('T3 非 active 且已 superseded 的现存 attempt 仍可独立认领，新尝试不继承', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  const replacement = ledger.retry(source.ref.taskId, 'new attempt');
  const before = attempt(ledger, source.ref);
  assert.ok(before.supersededBy);
  assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 130)), true);
  assert.deepEqual(attempt(ledger, source.ref), { ...before, speechEnqueued: true });
  assert.equal(ledger.get(source.ref.taskId)?.activeAttemptId, replacement.attemptId);
  assert.equal(attempt(ledger, replacement).speechEnqueued, undefined);
  assert.equal(assertWrites(ledger, [], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId)), false);
  ledger.close();
  const replayed = reopen(t, ledger.file);
  assert.deepEqual(attempt(replayed, source.ref), { ...before, speechEnqueued: true });
  assert.equal(attempt(replayed, replacement).speechEnqueued, undefined);
});

for (const missing of ['task', 'attempt'] as const) {
  test(`T3 claimAttemptSpeech 不存在的 ${missing} 抛既有账本错误且零 WAL`, (t) => {
    const ledger = openFile(t);
    const source = boundTask(ledger);
    const taskId = missing === 'task' ? 'missing-task' : source.ref.taskId;
    const attemptId = missing === 'attempt' ? 'missing-attempt' : source.ref.attemptId;
    assertWrites(ledger, [], () => assert.throws(() =>
      ledger.claimAttemptSpeech(taskId, attemptId, 140), new RegExp(`unknown ${missing}`)));
    assert.equal(attempt(ledger, source.ref).speechEnqueued, undefined);
    assert.deepEqual(ledger.outbox.listAll(), []);
  });
}

function appendClaim(
  ledger: FileBackgroundTaskLedgerV2,
  ref: AttemptRef,
  payload: unknown,
): void {
  const event = {
    schema: 2,
    ledgerSeq: ledger.ledgerSeq,
    type: 'attempt.speech_claimed',
    taskId: ref.taskId,
    attemptId: ref.attemptId,
    processEpoch: EPOCH,
    payload,
  };
  ledger.close();
  appendFileSync(ledger.file, `${JSON.stringify(event)}\n`, 'utf8');
}

for (const state of ['running', 'completed'] as const) {
  test(`T4 Neon ① 手写 speech_claimed WAL 回放将 ${state} attempt 置为 speechEnqueued`, (t) => {
    const ledger = openFile(t);
    const source = state === 'running' ? boundTask(ledger) : phaseA(ledger);
    const before = attempt(ledger, source.ref);
    const seq = ledger.ledgerSeq;
    appendClaim(ledger, source.ref, { atMs: 150 });
    assert.deepEqual(journal(ledger.file).filter((entry) => Number(entry['ledgerSeq']) >= seq)
      .map((entry) => entry['type']), ['attempt.speech_claimed']);
    let replayed: FileBackgroundTaskLedgerV2 | undefined;
    assert.doesNotThrow(() => { replayed = reopen(t, ledger.file); });
    assert.ok(replayed);
    assert.equal(replayed.ledgerSeq - seq, 1);
    assert.deepEqual(attempt(replayed, source.ref), { ...before, speechEnqueued: true });
    assert.equal(replayed.get(source.ref.taskId)?.activeAttemptId, source.ref.attemptId);
    assert.deepEqual(findAwaitingSpeechCandidates(replayed), []);
    assert.deepEqual(replayed.outbox.listAll(), []);
  });
}

const invalidClaimPayloads = [
  ['negative', { atMs: -1 }],
  ['string', { atMs: '150' }],
  ['missing', {}],
  ['null-time', { atMs: null }],
  ['nonfinite', { atMs: Infinity }],
] as const;
for (const [name, payload] of invalidClaimPayloads) {
  test(`T4 Neon ② speech_claimed 非法 atMs/payload ${name} 回放失败且错误指出事件`, (t) => {
    const ledger = openFile(t);
    const source = boundTask(ledger);
    // JSON 的非有限数会编码为 null，仍是必须拒绝的时间形状。
    appendClaim(ledger, source.ref, payload);
    assert.throws(() => reopen(t, ledger.file), /attempt\.speech_claimed/);
  });
}

for (const missing of ['task', 'attempt'] as const) {
  test(`T4 ③ speech_claimed 引用不存在的 ${missing} 时回放失败`, (t) => {
    const ledger = openFile(t);
    const source = boundTask(ledger);
    appendClaim(ledger, {
      taskId: missing === 'task' ? 'missing-task' : source.ref.taskId,
      attemptId: missing === 'attempt' ? 'missing-attempt' : source.ref.attemptId,
    }, { atMs: 150 });
    assert.throws(() => reopen(t, ledger.file), new RegExp(`unknown ${missing}`));
  });
}

for (const key of ['new', 'existing'] as const) {
  for (const invalid of ['atMs', 'speech', 'sourceRefs'] as const) {
    test(`T5 C1-08 ${key} 键的 ${invalid} 参数错误先于幂等和已认领硬闸`, (t) => {
      const ledger = openFile(t);
      const source = phaseA(ledger);
      const original = ledger.outbox.enqueue({
        sourceRefs: [source.ref], payload: { speech: '已有公告' }, idempotencyKey: 'K', atMs: 100,
      });
      assertAnnouncement(original, [source.ref], '已有公告');
      const before = ledger.outbox.listAll();
      const valid: EnqueueAnnouncementInput = {
        sourceRefs: [source.ref],
        payload: { speech: '合法正文' },
        idempotencyKey: key === 'existing' ? 'K' : 'new-K',
        atMs: 101,
        requireUnclaimed: true,
      };
      const changes = {
        atMs: { atMs: NaN },
        speech: { payload: { speech: ' ' } },
        sourceRefs: { sourceRefs: [source.ref, { taskId: '', attemptId: 'invalid' }] },
      };
      assertWrites(ledger, [], () => assert.throws(() => ledger.outbox.enqueue({
        ...valid, ...changes[invalid],
      }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error instanceof SpeechAlreadyClaimedError, false);
        assert.equal(error instanceof AnnouncementIdempotencyConflictError, false);
        assert.match(error.message, invalid === 'atMs' ? /atMs|finite/i : invalid === 'speech' ? /speech/i : /attempt ref|taskId|sourceRef/i);
        return true;
      }));
      assert.deepEqual(ledger.outbox.listAll(), before);
    });
  }
}

test('T5 未带闸的幂等命中沿用既有参数顺序，负时间仍按有限数接受', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  const first = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '原公告' }, idempotencyKey: 'K', atMs: -1,
  }));
  assertAnnouncement(first, [source.ref], '原公告');
  for (const changed of [{ atMs: NaN }, { payload: { speech: ' ' } }]) {
    const replay = assertWrites(ledger, [], () => ledger.outbox.enqueue({
      sourceRefs: [source.ref], payload: { speech: '原公告' }, idempotencyKey: 'K', atMs: -1,
      ...changed,
    }));
    assert.deepEqual(replay, first);
    assertAnnouncement(replay, [source.ref], '原公告');
  }
  const guarded = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [{ taskId: 'unknown', attemptId: 'unknown' }],
    payload: { speech: '合法负时间' }, atMs: -1, requireUnclaimed: true,
  }));
  assertAnnouncement(guarded, [{ taskId: 'unknown', attemptId: 'unknown' }], '合法负时间');
});

test('T6 C1-10 同键同 refs 在认领后返回原公告，同键异 refs 保持冲突错误', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  const other = phaseA(ledger, 'other');
  const original = ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '原公告' }, idempotencyKey: 'K',
  });
  assertAnnouncement(original, [source.ref], '原公告');
  assert.equal(assertWrites(ledger, [], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId)), false);
  const replay = assertWrites(ledger, [], () => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '重试正文' }, idempotencyKey: 'K', requireUnclaimed: true,
  }));
  assert.deepEqual(replay, original);
  assertAnnouncement(replay, [source.ref], '原公告');
  const before = ledger.outbox.listAll();
  assertWrites(ledger, [], () => assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [other.ref], payload: { speech: '重试正文' }, idempotencyKey: 'K', requireUnclaimed: true,
  }), AnnouncementIdempotencyConflictError));
  assert.deepEqual(ledger.outbox.listAll(), before);
});

test('T6 C1-10 新键硬闸错误提供 name、taskId、attemptId、message 与继承关系', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  enqueue(ledger, source.ref, '先到的普通公告');
  const before = ledger.outbox.listAll();
  assertWrites(ledger, [], () => assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '重复公告' }, idempotencyKey: 'new-K', requireUnclaimed: true,
  }), (error: unknown) => {
    assert.ok(error instanceof SpeechAlreadyClaimedError);
    assert.ok(error instanceof OutboxTransitionError);
    assert.equal(error.name, 'SpeechAlreadyClaimedError');
    assert.equal(error.taskId, source.ref.taskId);
    assert.equal(error.attemptId, source.ref.attemptId);
    assert.ok(error.message.includes(`${source.ref.taskId}:${source.ref.attemptId}`));
    return true;
  }));
  assert.deepEqual(ledger.outbox.listAll(), before);
});

for (const claimed of [false, true]) {
  test(`T7 同代次 running 无键 ${claimed ? '已认领默认降级 +1' : '未认领默认 +2'}，D6 保留 result.speech`, (t) => {
    const ledger = openFile(t);
    const source = boundTask(ledger);
    if (claimed) {
      assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
        ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 110)), true);
    }
    const result = { attemptId: source.ref.attemptId, status: 'completed' as const, summary: '核实完成', speech: '核实后的完整正文。' };
    const before = ledger.outbox.listAll();
    const outcome = assertWrites(ledger, claimed ? ['attempt.result'] : ['attempt.result', 'announce.enqueued'], () =>
      ledger.recordResult(source.ref.taskId, source.ref.attemptId, result));
    assert.equal(outcome.outcome, 'recorded');
    assert.equal(attempt(ledger, source.ref).state, 'completed');
    assert.deepEqual(attempt(ledger, source.ref).result, result);
    const resultEvent = journal(ledger.file).find((event) => event['type'] === 'attempt.result');
    assert.deepEqual(Object.keys(resultEvent?.['payload'] as object).sort(), ['atMs', 'result']);
    if (claimed) {
      assert.deepEqual(ledger.outbox.listAll(), before);
      assert.deepEqual(outcome, { outcome: 'recorded' });
    } else {
      assert.equal(ledger.outbox.listAll().length, 1);
      assertAnnouncement(ledger.outbox.listAll()[0], [source.ref], result.speech);
    }
    assert.equal(attempt(ledger, source.ref).speechEnqueued, true);
    assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
  });
}

for (const claimed of [false, true]) {
  test(`T7 C11-03 同代次同键异 refs，running A ${claimed ? '已认领只写结果' : '未认领对照仍抛冲突'}且保留 B 的幂等索引`, (t) => {
    const ledger = openFile(t);
    const a = boundTask(ledger, 'a');
    const b = boundTask(ledger, 'b');
    const existing = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
      sourceRefs: [b.ref], payload: { speech: '乙号占用键 K 的正文。' }, idempotencyKey: 'K',
    }));
    assertAnnouncement(existing, [b.ref], '乙号占用键 K 的正文。');
    if (claimed) {
      assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
        ledger.claimAttemptSpeech(a.ref.taskId, a.ref.attemptId, 110)), true);
    }
    assert.equal(attempt(ledger, a.ref).processEpoch, attempt(ledger, b.ref).processEpoch);
    assert.equal(attempt(ledger, a.ref).state, 'running');
    const before = ledger.outbox.listAll();
    const result = { attemptId: a.ref.attemptId, status: 'completed' as const, summary: '甲号完成', speech: '甲号保留的结果正文。' };
    if (claimed) {
      let outcome: ReturnType<BackgroundTaskLedgerV2['recordResult']> | undefined;
      assertWrites(ledger, ['attempt.result'], () => assert.doesNotThrow(() => {
        outcome = ledger.recordResult(a.ref.taskId, a.ref.attemptId, result, { idempotencyKey: 'K' });
      }, 'C11-03 claimed result must reach Phase A despite the announcement key conflict'));
      assert.deepEqual(outcome, { outcome: 'recorded' });
      assert.equal(attempt(ledger, a.ref).state, 'completed');
      assert.deepEqual(attempt(ledger, a.ref).result, result);
    } else {
      const beforeAttempt = attempt(ledger, a.ref);
      assertWrites(ledger, [], () => assert.throws(() =>
        ledger.recordResult(a.ref.taskId, a.ref.attemptId, result, { idempotencyKey: 'K' }),
      AnnouncementIdempotencyConflictError));
      assert.deepEqual(attempt(ledger, a.ref), beforeAttempt);
    }
    assert.deepEqual(ledger.outbox.listAll(), before);
    const replay = assertWrites(ledger, [], () => ledger.outbox.enqueue({
      sourceRefs: [b.ref], payload: { speech: '乙号重放输入。' }, idempotencyKey: 'K',
    }));
    assert.deepEqual(replay, existing);
    assertAnnouncement(replay, [b.ref], '乙号占用键 K 的正文。');
    assertWrites(ledger, [], () => assert.throws(() => ledger.outbox.enqueue({
      sourceRefs: [a.ref], payload: { speech: result.speech }, idempotencyKey: 'K',
    }), AnnouncementIdempotencyConflictError));
    assert.deepEqual(ledger.outbox.listAll(), before);
  });
}

test('T7 C11-03 同键同 refs 替代输入，running A 先入队即认领，补结果与终态重放仍返回原公告', (t) => {
  const ledger = openFile(t);
  const a = boundTask(ledger, 'a');
  const existing = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [a.ref], payload: { speech: '甲号先入队的正文。' }, idempotencyKey: 'K',
  }));
  assertAnnouncement(existing, [a.ref], '甲号先入队的正文。');
  assert.equal(attempt(ledger, a.ref).state, 'running');
  assert.equal(attempt(ledger, a.ref).speechEnqueued, true);
  const before = ledger.outbox.listAll();
  const result = { attemptId: a.ref.attemptId, status: 'completed' as const, summary: '甲号补结果', speech: '甲号后到的结果正文。' };
  const outcome = assertWrites(ledger, ['attempt.result'], () =>
    ledger.recordResult(a.ref.taskId, a.ref.attemptId, result, { idempotencyKey: 'K' }));
  assert.deepEqual(outcome, { outcome: 'recorded', announcement: existing });
  assert.equal(attempt(ledger, a.ref).state, 'completed');
  assert.deepEqual(attempt(ledger, a.ref).result, result);
  const replay = assertWrites(ledger, [], () =>
    ledger.recordResult(a.ref.taskId, a.ref.attemptId, result, { idempotencyKey: 'K' }));
  assert.deepEqual(replay, outcome);
  assertWrites(ledger, [], () => assert.throws(() => ledger.recordResult(a.ref.taskId, a.ref.attemptId, {
    ...result, status: 'failed',
  }, { idempotencyKey: 'K' }), /cannot change settled status/));
  assert.deepEqual(ledger.outbox.listAll(), before);
  assertAnnouncement(ledger.outbox.listAll()[0], [a.ref], '甲号先入队的正文。');
});

for (const initialState of ['running', 'phase-a'] as const) {
  for (const injectConflict of [false, true]) {
    test(`T8 C1-06 ${initialState} 兄弟 ${injectConflict ? '一次性硬闸拒绝后恢复兜底' : '无注入对照正常入队'}，report/deliver 独立计数`, async (t) => {
      const ledger = openFile(t);
      const a = phaseA(ledger, 'a');
      enqueue(ledger, a.ref, '甲号已播正文。');
      const bRef = { taskId: 'task-b', attemptId: 'attempt-b' };
      let injected = false;
      const wrapped = withEnqueue(ledger, (input, outbox) => {
        if (injectConflict && !injected && input.requireUnclaimed === true) {
          assert.deepEqual(input.sourceRefs, [bRef]);
          assert.equal(input.payload.speech, BATCH_SPEECH);
          injected = true;
          throw new SpeechAlreadyClaimedError(bRef);
        }
        return outbox.enqueue(input);
      });
      const clock = new VirtualClock();
      const { bus, reports, deliveries, logs } = busHarness(t, wrapped, clock);
      const b = initialState === 'phase-a'
        ? phaseA(ledger, 'b', { summary: BATCH_SPEECH })
        : { ref: bRef, targetId: 'target-b', kind: 'job' as const };
      if (initialState === 'running') {
        const handle = bus.adoptDispatched({ query: '核实 b', source: 'dsh_background' }, {
          ...bRef, asyncTargetId: b.targetId, asyncKind: 'job',
        });
        assert.equal(handle.taskId, bRef.taskId);
        assert.equal(handle.attemptId, bRef.attemptId);
      }
      assert.equal(clock.pending, 0);
      const meta: AnnounceMeta = { evidences: [
        { targetId: a.targetId, kind: a.kind, status: 'completed' },
        { targetId: b.targetId, kind: b.kind, status: 'completed' },
      ] };
      const before = ledger.ledgerSeq;
      bus.ingestExternalAnnouncement(BATCH_SPEECH, undefined, undefined, undefined, meta);
      const phaseAWrites = initialState === 'running' ? ['attempt.result'] : [];
      const expectedTypes = injectConflict ? phaseAWrites : [...phaseAWrites, 'announce.enqueued'];
      assert.equal(ledger.ledgerSeq - before, expectedTypes.length);
      assert.deepEqual(journal(ledger.file).filter((event) => Number(event['ledgerSeq']) >= before)
        .map((event) => event['type']), expectedTypes);
      const bAttempt = attempt(ledger, b.ref);
      assert.equal(bAttempt.state, 'completed');
      assert.equal(bAttempt.result?.speech, undefined, 'running sibling is persisted in Phase A shape');
      if (injectConflict) {
        assert.equal(injected, true);
        assert.equal(bAttempt.speechEnqueued, undefined);
        assert.equal(isAttemptAwaitingSpeech(ledger, b.ref), true);
        assert.equal(clock.pending, 1, 'one batch fallback timer survives rejection');
        assert.equal(ledger.outbox.listAll().length, 1, 'rejection added no announcement');
        assert.deepEqual(reports, []);
        assert.deepEqual(deliveries, []);
        assert.ok(logs.some((line) => line.includes('已认领') && line.includes(`${bRef.taskId}:${bRef.attemptId}`)));
        const fallbackStart = ledger.ledgerSeq;
        await clock.runUntil(2501);
        assert.equal(ledger.ledgerSeq - fallbackStart, 1);
        assert.deepEqual(journal(ledger.file).filter((event) => Number(event['ledgerSeq']) >= fallbackStart)
          .map((event) => event['type']), ['announce.enqueued']);
      } else {
        assert.equal(injected, false);
        await clock.runUntil(2501);
      }
      const bAnnouncements = ledger.outbox.listAll().filter((entry) => entry.sourceRefs.some((ref) => ref.taskId === bRef.taskId));
      assert.equal(bAnnouncements.length, 1);
      assertAnnouncement(bAnnouncements[0], [bRef], BATCH_SPEECH);
      assert.equal(reports.length, 1);
      assert.deepEqual(reports[0]?.sourceRefs, [bRef]);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]?.speech, BATCH_SPEECH);
      assert.deepEqual(deliveries[0]?.sourceRefs, [bRef]);
      assertWrites(ledger, [], () => bus.ingestExternalAnnouncement(BATCH_SPEECH, undefined, undefined, undefined, meta));
      await clock.runUntil(5002);
      assert.equal(reports.length, 1);
      assert.equal(deliveries.length, 1);
      assert.equal(ledger.outbox.listAll().length, 2);
    });
  }
}

for (const injectClaim of [false, true]) {
  test(`T8 §10-8(f) Phase A 订阅${injectClaim ? '在预检后同步认领 C，硬闸拒绝后仅 B 兜底' : '不认领 C 的单变量对照正常合批'}，全文只交付一次`, async (t) => {
    const ledger = openFile(t);
    const clock = new VirtualClock();
    const speech = '甲号核实完成。乙号核实完成。丙号核实完成。';
    const a = phaseA(ledger, 'a');
    enqueue(ledger, a.ref, '甲号已播正文。');
    const enqueueInputs: EnqueueAnnouncementInput[] = [];
    const wrapped = withEnqueue(ledger, (input, outbox) => {
      if (input.requireUnclaimed === true) enqueueInputs.push(structuredClone(input));
      return outbox.enqueue(input);
    });
    const { bus, reports, deliveries, logs } = busHarness(t, wrapped, clock);
    const b = adoptRunning(bus, ledger, 'b');
    const c = adoptRunning(bus, ledger, 'c');
    let trigger: { readonly bState: string; readonly cState: string; readonly cClaimed: boolean } | undefined;
    let claimResult: boolean | undefined;
    const unsubscribe = ledger.subscribe((events) => {
      if (trigger !== undefined || !events.some((event) => event.type === 'attempt.result' && event.taskId === b.ref.taskId)) return;
      trigger = {
        bState: attempt(ledger, b.ref).state,
        cState: attempt(ledger, c.ref).state,
        cClaimed: attempt(ledger, c.ref).speechEnqueued === true,
      };
      if (injectClaim) claimResult = ledger.claimAttemptSpeech(c.ref.taskId, c.ref.attemptId, 110);
    });
    t.after(unsubscribe);
    const meta: AnnounceMeta = { evidences: [a, b, c].map((entry) => ({
      targetId: entry.targetId, kind: entry.kind, status: 'completed' as const,
    })) };
    const before = ledger.ledgerSeq;
    bus.ingestExternalAnnouncement(speech, undefined, undefined, undefined, meta);
    assertWalSince(ledger, before, injectClaim
      ? ['attempt.result', 'attempt.speech_claimed', 'attempt.result']
      : ['attempt.result', 'attempt.result', 'announce.enqueued']);
    assert.deepEqual(trigger, { bState: 'completed', cState: 'running', cClaimed: false }, 'claim is triggered after preflight by the first Phase A commit');
    assert.equal(claimResult, injectClaim ? true : undefined);
    assert.equal(enqueueInputs.length, 1);
    assert.deepEqual(enqueueInputs[0]?.sourceRefs, [b.ref, c.ref], 'C passed preflight before the synchronous claim');
    assert.equal(enqueueInputs[0]?.payload.speech, speech);
    for (const source of [b, c]) {
      assert.equal(attempt(ledger, source.ref).state, 'completed');
      assert.equal(attempt(ledger, source.ref).result?.speech, undefined);
      assert.equal(source.handle.state(), 'completed');
    }
    if (injectClaim) {
      assert.equal(isAttemptAwaitingSpeech(ledger, b.ref), true);
      assert.equal(isAttemptAwaitingSpeech(ledger, c.ref), false);
      assert.equal(clock.pending, 1);
      assert.equal(ledger.outbox.listAll().length, 1);
      assertAnnouncement(ledger.outbox.listAll()[0], [a.ref], '甲号已播正文。');
      assert.deepEqual(reports, []);
      assert.deepEqual(deliveries, []);
      assert.ok(logs.some((line) => line.includes('已认领') && line.includes(`${c.ref.taskId}:${c.ref.attemptId}`)));
    }
    const fallbackStart = ledger.ledgerSeq;
    await clock.runUntil(2501);
    assertWalSince(ledger, fallbackStart, injectClaim ? ['announce.enqueued'] : []);
    const refs = injectClaim ? [b.ref] : [b.ref, c.ref];
    const announcements = ledger.outbox.listAll();
    assert.equal(announcements.length, 2);
    assertAnnouncement(announcements[0], [a.ref], '甲号已播正文。');
    assertAnnouncement(announcements[1], refs, speech);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0]?.sourceRefs, refs);
    assert.equal(reports[0]?.verbatim ?? reports[0]?.summary, speech);
    assert.equal(deliveries.length, 1);
    assert.deepEqual(deliveries[0]?.sourceRefs, refs);
    assert.equal(deliveries[0]?.speech, speech);
    assert.equal(clock.pending, 0);
    const settledSeq = ledger.ledgerSeq;
    await clock.runUntil(5002);
    assertWalSince(ledger, settledSeq, []);
    assert.equal(reports.length, 1);
    assert.equal(deliveries.length, 1);
  });
}

for (const claimed of [[], ['a'], ['a', 'b']] as const) {
  const label = claimed.length === 0 ? '去认领对照' : claimed.length === 1 ? '仅 A 已认领' : 'A、B 全部已认领';
  test(`T14 C11-01 同代次 running A/B ${label}，均写 Phase A 终态且仅未认领 refs 入队`, async (t) => {
    const ledger = openFile(t);
    const clock = new VirtualClock();
    const { bus, reports, deliveries } = busHarness(t, ledger, clock);
    const a = adoptRunning(bus, ledger, 'a');
    const b = adoptRunning(bus, ledger, 'b');
    for (const source of [a, b]) {
      if (claimed.some((id) => source.ref.taskId === `task-${id}`)) {
        assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
          ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 110)), true);
      }
    }
    const refs = [a, b].filter((source) => !claimed.some((id) => source.ref.taskId === `task-${id}`))
      .map((source) => source.ref);
    const meta: AnnounceMeta = { evidences: [a, b].map((source) => ({
      targetId: source.targetId, kind: source.kind, status: 'completed' as const,
    })) };
    const before = ledger.ledgerSeq;
    bus.ingestExternalAnnouncement(BATCH_SPEECH, undefined, undefined, undefined, meta);
    assertWalSince(ledger, before, ['attempt.result', 'attempt.result', ...(refs.length === 0 ? [] : ['announce.enqueued'])]);
    const resultEvents = journal(ledger.file).filter((event) => Number(event['ledgerSeq']) >= before && event['type'] === 'attempt.result');
    assert.deepEqual(resultEvents.map((event) => event['taskId']).sort(), [a.ref.taskId, b.ref.taskId]);
    for (const source of [a, b]) {
      const entry = attempt(ledger, source.ref);
      assert.equal(entry.state, 'completed', 'claimed running targets must also settle');
      assert.equal(entry.result?.status, 'completed');
      assert.equal(entry.result?.summary, BATCH_SPEECH);
      assert.equal(entry.result?.speech, undefined);
      assert.equal(entry.speechEnqueued, true);
      assert.equal(source.handle.state(), 'completed', 'local handle has no running residue');
    }
    assert.equal(clock.pending, 0, 'successful or fully claimed batches need no fallback');
    const settledSeq = ledger.ledgerSeq;
    await clock.runUntil(2501);
    assertWalSince(ledger, settledSeq, []);
    if (refs.length === 0) {
      assert.deepEqual(ledger.outbox.listAll(), []);
      assert.deepEqual(reports, []);
      assert.deepEqual(deliveries, []);
    } else {
      assertBatchOutput(ledger, reports, deliveries, refs, BATCH_SPEECH);
    }
    assert.equal(clock.pending, 0);
  });
}

for (const injectConflict of [false, true]) {
  test(`T15 C11-02 两个未认领 running 兄弟 ${injectConflict ? '一次硬闸拒绝后整批兜底' : '无注入单变量对照'}只入队一份全文`, async (t) => {
    const { bus, ledger, clock, b, c, meta, phaseAWrites, enqueueInputs, reports, deliveries, logs } =
      batchFallbackHarness(t, { rejectEnqueues: injectConflict ? 1 : 0 });
    assertWrites(ledger, injectConflict ? phaseAWrites : [...phaseAWrites, 'announce.enqueued'], () =>
      bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
    assert.equal(enqueueInputs.length, 1);
    assert.deepEqual(enqueueInputs[0]?.sourceRefs, [b.ref, c.ref]);
    assert.equal(enqueueInputs[0]?.payload.speech, BC_BATCH_SPEECH);
    for (const source of [b, c]) {
      assert.equal(attempt(ledger, source.ref).state, 'completed');
      assert.equal(attempt(ledger, source.ref).result?.speech, undefined);
      assert.equal(attempt(ledger, source.ref).result?.summary, BC_BATCH_SPEECH);
      assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), injectConflict);
    }
    if (injectConflict) {
      assert.deepEqual(ledger.outbox.listAll(), []);
      assert.deepEqual(reports, []);
      assert.deepEqual(deliveries, []);
      assert.ok(logs.some((line) => line.includes('已认领') && line.includes(`${b.ref.taskId}:${b.ref.attemptId}`)));
    } else {
      assert.equal(clock.pending, 0);
    }
    const before = ledger.ledgerSeq;
    await clock.runUntil(2501);
    assertBatchOutput(ledger, reports, deliveries, [b.ref, c.ref], BC_BATCH_SPEECH);
    assertWalSince(ledger, before, injectConflict ? ['announce.enqueued'] : []);
    assert.equal(enqueueInputs.length, injectConflict ? 2 : 1);
    for (const input of enqueueInputs) {
      assert.deepEqual(input.sourceRefs, [b.ref, c.ref]);
      assert.equal(input.payload.speech, BC_BATCH_SPEECH);
      assert.equal(input.requireUnclaimed, true);
    }
    assert.equal(clock.pending, 0);
    const settledSeq = ledger.ledgerSeq;
    await clock.runUntil(5002);
    assertWalSince(ledger, settledSeq, []);
    assertBatchOutput(ledger, reports, deliveries, [b.ref, c.ref], BC_BATCH_SPEECH);
  });
}

for (const injectConflict of [false, true]) {
  test(`T15b C11-02 原生 Phase A B 已挂逐条计时器 + running C ${injectConflict ? '硬闸拒绝' : '无注入对照'}，混批全文只交付一次`, async (t) => {
    const { bus, ledger, clock, b, c, meta, phaseAWrites, enqueueInputs, reports, deliveries } =
      batchFallbackHarness(t, { nativeB: true, rejectEnqueues: injectConflict ? 1 : 0 });
    assert.equal(clock.pending, 1);
    assertWrites(ledger, injectConflict ? phaseAWrites : [...phaseAWrites, 'announce.enqueued'], () =>
      bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
    assert.equal(attempt(ledger, b.ref).result?.summary, '乙号原生核实完成。');
    assert.equal(attempt(ledger, c.ref).result?.summary, BC_BATCH_SPEECH);
    for (const source of [b, c]) {
      assert.equal(attempt(ledger, source.ref).result?.speech, undefined);
      assert.equal(attempt(ledger, source.ref).state, 'completed');
    }
    const fallbackTimers = clock.pending;
    if (injectConflict) {
      assert.deepEqual(ledger.outbox.listAll(), []);
      assert.deepEqual(reports, []);
      assert.deepEqual(deliveries, []);
    }
    const before = ledger.ledgerSeq;
    await clock.runUntil(2501);
    assertBatchOutput(ledger, reports, deliveries, [b.ref, c.ref], BC_BATCH_SPEECH);
    assert.equal(fallbackTimers, injectConflict ? 1 : 0, 'native timer is cancelled before installing the single batch timer');
    assertWalSince(ledger, before, injectConflict ? ['announce.enqueued'] : []);
    assert.equal(enqueueInputs.length, injectConflict ? 2 : 1);
    for (const input of enqueueInputs) {
      assert.deepEqual(input.sourceRefs, [b.ref, c.ref]);
      assert.equal(input.payload.speech, BC_BATCH_SPEECH);
      assert.equal(input.requireUnclaimed, true);
    }
    assert.equal(clock.pending, 0);
    const settledSeq = ledger.ledgerSeq;
    await clock.runUntil(5002);
    assertWalSince(ledger, settledSeq, []);
    assertBatchOutput(ledger, reports, deliveries, [b.ref, c.ref], BC_BATCH_SPEECH);
  });
}

for (const claimAll of [false, true]) {
  test(`T16 C11-02 到期重过滤，${claimAll ? 'B/C 全认领为零 WAL no-op' : '仅 C 认领后公告只引用 B 且保留合批全文'}`, async (t) => {
    const { bus, ledger, clock, b, c, meta, phaseAWrites, enqueueInputs, reports, deliveries } = batchFallbackHarness(t);
    assertWrites(ledger, phaseAWrites, () =>
      bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
    assert.equal(enqueueInputs.length, 1);
    assert.deepEqual(enqueueInputs[0]?.sourceRefs, [b.ref, c.ref]);
    assert.equal(enqueueInputs[0]?.payload.speech, BC_BATCH_SPEECH);
    assert.deepEqual(ledger.outbox.listAll(), []);
    assert.deepEqual(reports, []);
    assert.deepEqual(deliveries, []);
    await clock.runUntil(1000);
    assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
      ledger.claimAttemptSpeech(c.ref.taskId, c.ref.attemptId, 1000)), true);
    if (claimAll) {
      assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
        ledger.claimAttemptSpeech(b.ref.taskId, b.ref.attemptId, 1000)), true);
    }
    const before = ledger.ledgerSeq;
    await clock.runUntil(2501);
    assertWalSince(ledger, before, claimAll ? [] : ['announce.enqueued']);
    assert.equal(enqueueInputs.length, claimAll ? 1 : 2);
    if (claimAll) {
      assert.deepEqual(ledger.outbox.listAll(), []);
      assert.deepEqual(reports, []);
      assert.deepEqual(deliveries, []);
    } else {
      assertBatchOutput(ledger, reports, deliveries, [b.ref], BC_BATCH_SPEECH);
      assert.deepEqual(enqueueInputs[1]?.sourceRefs, [b.ref]);
      assert.equal(enqueueInputs[1]?.payload.speech, BC_BATCH_SPEECH);
      assert.equal(enqueueInputs[1]?.requireUnclaimed, true);
    }
    assert.equal(clock.pending, 0);
    const settledSeq = ledger.ledgerSeq;
    await clock.runUntil(5002);
    assertWalSince(ledger, settledSeq, []);
    assert.equal(reports.length, claimAll ? 0 : 1);
    assert.equal(deliveries.length, claimAll ? 0 : 1);
  });
}

test('T16 C11-02 到期再次硬闸拒绝即放弃，兄弟仍是 INV-4 候选且再推进 2501ms 不重排', async (t) => {
  const { bus, ledger, clock, b, c, meta, phaseAWrites, enqueueInputs, reports, deliveries, logs } =
    batchFallbackHarness(t, { rejectEnqueues: 2 });
  assertWrites(ledger, phaseAWrites, () =>
    bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
  const before = ledger.ledgerSeq;
  await clock.runUntil(2501);
  assertWalSince(ledger, before, []);
  assert.equal(enqueueInputs.length, 2, 'one initial attempt and one fire-time attempt');
  for (const input of enqueueInputs) {
    assert.deepEqual(input.sourceRefs, [b.ref, c.ref]);
    assert.equal(input.payload.speech, BC_BATCH_SPEECH);
    assert.equal(input.requireUnclaimed, true);
  }
  assert.equal(logs.filter((line) => line.includes('已认领') && line.includes(`${b.ref.taskId}:${b.ref.attemptId}`)).length, 2);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(reports, []);
  assert.deepEqual(deliveries, []);
  assert.equal(clock.pending, 0);
  for (const source of [b, c]) {
    assert.equal(attempt(ledger, source.ref).state, 'completed');
    assert.equal(attempt(ledger, source.ref).result?.speech, undefined);
    assert.equal(attempt(ledger, source.ref).speechEnqueued, undefined);
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), true);
  }
  compactToZero(ledger);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger).map(({ taskId, attemptId }) => ({ taskId, attemptId })), [b.ref, c.ref]);
  const settledSeq = ledger.ledgerSeq;
  await clock.runUntil(5002);
  assertWalSince(ledger, settledSeq, []);
  assert.equal(enqueueInputs.length, 2);
  assert.equal(clock.pending, 0);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(reports, []);
  assert.deepEqual(deliveries, []);
});

test('T17 C11-02 硬闸拒绝后整批仅登记一个计时器，dispose 立即清零', async (t) => {
  const { bus, ledger, clock, meta, phaseAWrites, enqueueInputs, reports, deliveries } = batchFallbackHarness(t);
  assertWrites(ledger, phaseAWrites, () =>
    bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
  assert.equal(clock.pending, 1, 'exactly one fallback timer for the batch');
  assertWrites(ledger, [], () => bus.dispose());
  assert.equal(clock.pending, 0);
  const before = ledger.ledgerSeq;
  await clock.runUntil(2501);
  assertWalSince(ledger, before, []);
  assert.equal(enqueueInputs.length, 1);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(reports, []);
  assert.deepEqual(deliveries, []);
});

test('T17 C11-02 到期前 dispose 清除兜底，推进 2501ms 无入队、report 或 deliver', async (t) => {
  const { bus, ledger, clock, meta, phaseAWrites, enqueueInputs, reports, deliveries } = batchFallbackHarness(t);
  assertWrites(ledger, phaseAWrites, () =>
    bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
  await clock.runUntil(1000);
  assertWrites(ledger, [], () => bus.dispose());
  assert.equal(clock.pending, 0);
  const before = ledger.ledgerSeq;
  await clock.runUntil(2501);
  assertWalSince(ledger, before, []);
  assert.equal(enqueueInputs.length, 1);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(reports, []);
  assert.deepEqual(deliveries, []);
});

test('T17 C11-02 到期前全部 refs 被 claim 即清除计时器，最终一次 claim 后立即为零', async (t) => {
  const { bus, ledger, clock, b, c, meta, phaseAWrites, enqueueInputs, reports, deliveries } = batchFallbackHarness(t);
  assertWrites(ledger, phaseAWrites, () =>
    bus.ingestExternalAnnouncement(BC_BATCH_SPEECH, undefined, undefined, undefined, meta));
  await clock.runUntil(1000);
  assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
    ledger.claimAttemptSpeech(c.ref.taskId, c.ref.attemptId, 1000)), true);
  assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
    ledger.claimAttemptSpeech(b.ref.taskId, b.ref.attemptId, 1000)), true);
  assert.ok(clock.now() < DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(clock.pending, 0, 'all refs claimed must clear the timer before its deadline');
  const before = ledger.ledgerSeq;
  await clock.runUntil(2501);
  assertWalSince(ledger, before, []);
  assert.equal(enqueueInputs.length, 1);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(reports, []);
  assert.deepEqual(deliveries, []);
});

test('T9 同代次压缩保留的 continuable 终态 A 已认领，合批只引用 B 且正文保留全文', async (t) => {
  const ledger = openFile(t);
  const a = phaseA(ledger, 'a', { kind: 'continuable_subagent' });
  const aAnnouncement = enqueue(ledger, a.ref, '甲号已播正文。');
  assertWrites(ledger, ['announce.attempted'], () => ledger.outbox.recordAttempt(aAnnouncement.announceId, { kind: 'spoken' }));
  const b = phaseA(ledger, 'b');
  const beforeCompact = ledger.ledgerSeq;
  ledger.compact({ retainCompletedTasks: 0, retainContinuableRefs: 1, retainTerminalAnnouncements: 0, atMs: 200 });
  assert.equal(ledger.ledgerSeq - beforeCompact, 1);
  assert.deepEqual(journal(ledger.file).map((event) => event['type']), ['ledger.snapshot']);
  assert.equal(attempt(ledger, a.ref).state, 'completed');
  assert.equal(attempt(ledger, a.ref).processEpoch, ledger.processEpoch);
  assert.equal(attempt(ledger, a.ref).speechEnqueued, true);
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.equal(isAttemptAwaitingSpeech(ledger, b.ref), true);
  const clock = new VirtualClock();
  const { bus, reports, deliveries } = busHarness(t, ledger, clock);
  const meta: AnnounceMeta = { evidences: [
    { targetId: a.targetId, kind: a.kind, status: 'completed' },
    { targetId: b.targetId, kind: b.kind, status: 'completed' },
  ] };
  assertWrites(ledger, ['announce.enqueued'], () => bus.ingestExternalAnnouncement(BATCH_SPEECH, undefined, undefined, undefined, meta));
  await clock.runUntil(2501);
  assert.equal(ledger.outbox.listAll().length, 1);
  assertAnnouncement(ledger.outbox.listAll()[0], [b.ref], BATCH_SPEECH);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.sourceRefs, [b.ref]);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.speech, BATCH_SPEECH);
  assertWrites(ledger, [], () => bus.ingestExternalAnnouncement(BATCH_SPEECH, undefined, undefined, undefined, meta));
  await clock.runUntil(5002);
  assert.equal(reports.length, 1);
  assert.equal(deliveries.length, 1);
});

test('T-C1-6 硬闸拒绝显式认领 ref，零 WAL 且 Outbox 保持原值', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 120)), true);
  const before = ledger.outbox.listAll();
  assertWrites(ledger, [], () => assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '重复公告' }, requireUnclaimed: true,
  }), SpeechAlreadyClaimedError));
  assert.deepEqual(ledger.outbox.listAll(), before);
});

test('T-C1-6 未带闸保持 1:N，同键同 refs 幂等，独立内存 Outbox 忽略 requireUnclaimed', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  const first = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '第一条公告' }, idempotencyKey: 'K',
  }));
  assertAnnouncement(first, [source.ref], '第一条公告');
  const replay = assertWrites(ledger, [], () => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '同键重试' }, idempotencyKey: 'K', requireUnclaimed: true,
  }));
  assert.deepEqual(replay, first);
  assertAnnouncement(replay, [source.ref], '第一条公告');
  const second = enqueue(ledger, source.ref, '第二条普通公告');
  assert.notEqual(first.announceId, second.announceId);
  assert.equal(ledger.outbox.listAll().length, 2);
  const independent = new InMemoryAnnouncementOutbox();
  const entry = independent.enqueue({ sourceRefs: [source.ref], payload: { speech: '独立内存公告' }, requireUnclaimed: true });
  assertAnnouncement(entry, [source.ref], '独立内存公告');
  assert.equal(Object.hasOwn(entry, 'requireUnclaimed'), false);
  assert.equal(independent.listAll().length, 1);
});

test('T-C1-6 未认领 ref 带闸入队 +1 并认领，requireUnclaimed 不写公告或 WAL', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  const entry = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [source.ref], payload: { speech: '唯一公告' }, requireUnclaimed: true,
  }));
  assertAnnouncement(entry, [source.ref], '唯一公告');
  assert.equal(attempt(ledger, source.ref).speechEnqueued, true);
  assert.equal(Object.hasOwn(entry, 'requireUnclaimed'), false);
  assert.equal(readFileSync(ledger.file, 'utf8').includes('requireUnclaimed'), false);
});

test('T-C1-7 Phase B 遭普通公告抢占只审计，report 与 deliver 均为零', async (t) => {
  const ledger = openFile(t);
  const clock = new VirtualClock();
  let injected = false;
  const winnerSpeech = '普通公告抢先入队。';
  const wrapped = withEnqueue(ledger, (input, outbox) => {
    if (!injected && input.requireUnclaimed === true) {
      injected = true;
      const entry = outbox.enqueue({ sourceRefs: input.sourceRefs, payload: { speech: winnerSpeech } });
      assertAnnouncement(entry, input.sourceRefs ?? [], winnerSpeech);
    }
    return outbox.enqueue(input);
  });
  const { bus, reports, deliveries, logs } = busHarness(t, wrapped, clock);
  const ref = { taskId: 'task-race', attemptId: 'attempt-race' };
  bus.adoptDispatched({ query: '核实 race', source: 'dsh_background' }, {
    ...ref, asyncTargetId: 'target-race', asyncKind: 'job',
  });
  const before = ledger.ledgerSeq;
  assert.equal(bus.settleNativeExecution({ targetId: 'target-race', kind: 'job', status: 'completed', detail: '原生兜底正文。' }), true);
  await clock.runUntil(2501);
  assert.equal(injected, true);
  assert.equal(ledger.ledgerSeq - before, 2);
  assert.deepEqual(journal(ledger.file).filter((event) => Number(event['ledgerSeq']) >= before)
    .map((event) => event['type']), ['attempt.result', 'announce.enqueued']);
  assert.equal(ledger.outbox.listAll().length, 1);
  assertAnnouncement(ledger.outbox.listAll()[0], [ref], winnerSpeech);
  assert.equal(attempt(ledger, ref).speechEnqueued, true);
  assert.ok(logs.some((line) => line.includes('已认领') && line.includes(`${ref.taskId}:${ref.attemptId}`)));
  assert.deepEqual(reports, []);
  assert.deepEqual(deliveries, []);
});

test('T10 T-C1-11 未认领 Phase A +1、默认 +2、Phase B +1 的类型与条数稳定', (t) => {
  const ledger = openFile(t);
  const a = boundTask(ledger, 'a');
  assertWrites(ledger, ['attempt.result'], () => ledger.recordResult(a.ref.taskId, a.ref.attemptId, {
    attemptId: a.ref.attemptId, status: 'completed', summary: 'Phase A 结果',
  }, { enqueue: false }));
  assert.equal(attempt(ledger, a.ref).speechEnqueued, undefined);
  assert.deepEqual(ledger.outbox.listAll(), []);
  const b = boundTask(ledger, 'b');
  assertWrites(ledger, ['attempt.result', 'announce.enqueued'], () => ledger.recordResult(b.ref.taskId, b.ref.attemptId, {
    attemptId: b.ref.attemptId, status: 'completed', summary: '默认结果',
  }));
  assertAnnouncement(ledger.outbox.listAll()[0], [b.ref], '默认结果');
  const phaseB = assertWrites(ledger, ['announce.enqueued'], () => ledger.outbox.enqueue({
    sourceRefs: [a.ref], payload: { speech: 'Phase B 正文' }, requireUnclaimed: true,
  }));
  assertAnnouncement(phaseB, [a.ref], 'Phase B 正文');
  assert.equal(ledger.outbox.listAll().length, 2);
});

test('T10 claim +1、重复 claim 0、已认领默认降级 +1 的事件类型独立计数', (t) => {
  const ledger = openFile(t);
  const source = boundTask(ledger);
  assert.equal(assertWrites(ledger, ['attempt.speech_claimed'], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 110)), true);
  assert.equal(assertWrites(ledger, [], () =>
    ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 111)), false);
  assertWrites(ledger, ['attempt.result'], () => ledger.recordResult(source.ref.taskId, source.ref.attemptId, {
    attemptId: source.ref.attemptId, status: 'completed', summary: '认领后结果', speech: '保留的正文',
  }));
  assert.equal(attempt(ledger, source.ref).result?.speech, '保留的正文');
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('T10 旧 schema v2 四种事件 WAL 同代次原样回放，旧快照原样重开', (t) => {
  const ledger = openFile(t);
  const source = phaseA(ledger);
  const bytes = readFileSync(ledger.file, 'utf8');
  assert.deepEqual(journal(ledger.file).map((event) => event['type']), [
    'task.created', 'attempt.started', 'attempt.handoff', 'attempt.result',
  ]);
  assert.ok(journal(ledger.file).every((event) => event['schema'] === 2));
  const beforeTask = ledger.get(source.ref.taskId);
  const seq = ledger.ledgerSeq;
  ledger.close();
  const replayed = reopen(t, ledger.file);
  assert.equal(replayed.ledgerSeq - seq, 0);
  assert.deepEqual(replayed.get(source.ref.taskId), beforeTask);
  assert.equal(isAttemptAwaitingSpeech(replayed, source.ref), true);
  assert.equal(readFileSync(replayed.file, 'utf8'), bytes);
  compactToZero(replayed);
  const snapshotBytes = readFileSync(replayed.file, 'utf8');
  const snapshotSeq = replayed.ledgerSeq;
  replayed.close();
  const snapshotReplay = reopen(t, replayed.file);
  assert.equal(snapshotReplay.ledgerSeq - snapshotSeq, 0);
  assert.deepEqual(snapshotReplay.get(source.ref.taskId), beforeTask);
  assert.equal(isAttemptAwaitingSpeech(snapshotReplay, source.ref), true);
  assert.equal(readFileSync(snapshotReplay.file, 'utf8'), snapshotBytes);
});

test('T12 RecordResultV2Options 与 attempt.result 类型删除旧认领字段', () => {
  const options: RecordResultV2Options = {
    enqueue: false,
    // @ts-expect-error C1.1 removes the old result-time claim option.
    claimSpeech: true,
  };
  const payload: LedgerV2PayloadByType['attempt.result'] = {
    result: { attemptId: 'type-only', status: 'completed', summary: 'type-only' },
    atMs: 100,
    // @ts-expect-error C1.1 result events only contain result and atMs.
    speechClaimed: true,
  };
  assert.equal(options.enqueue, false);
  assert.equal(payload.atMs, 100);
  const source = withoutComments(readFileSync(new URL('../src/background-task-ledger-v2.ts', import.meta.url), 'utf8'));
  assert.doesNotMatch(source, /\bclaimSpeech\b|\bspeechClaimed\b/);
});

test('T12 attempt.result 的 Phase A、默认、静默、幂等补结果路径只写 result 与 atMs', (t) => {
  const ledger = openFile(t);
  for (const path of ['phase-a', 'default', 'silent', 'idempotent'] as const) {
    const source = boundTask(ledger, path, { silent: path === 'silent' });
    if (path === 'idempotent') {
      const entry = ledger.outbox.enqueue({
        sourceRefs: [source.ref], payload: { speech: '提前入队正文' }, idempotencyKey: 'result-key',
      });
      assertAnnouncement(entry, [source.ref], '提前入队正文');
    }
    ledger.recordResult(source.ref.taskId, source.ref.attemptId, {
      attemptId: source.ref.attemptId, status: 'completed', summary: `result ${path}`,
    }, {
      ...(path === 'phase-a' ? { enqueue: false } : {}),
      ...(path === 'idempotent' ? { idempotencyKey: 'result-key' } : {}),
    });
  }
  const resultEvents = journal(ledger.file).filter((event) => event['type'] === 'attempt.result');
  assert.equal(resultEvents.length, 4);
  for (const event of resultEvents) {
    assert.deepEqual(Object.keys(event['payload'] as object).sort(), ['atMs', 'result']);
  }
  for (const entry of ledger.outbox.listAll()) {
    const ref = entry.sourceRefs[0]!;
    const path = ref.taskId.slice('task-'.length);
    assertAnnouncement(entry, [ref], path === 'idempotent' ? '提前入队正文' : `result ${path}`);
  }
});

test('T12 bus 与 bridge 删除旧认领注册、撤销、透传与 claimScope', () => {
  const bus = withoutComments(readFileSync(new URL('../src/background-task-bus.ts', import.meta.url), 'utf8'));
  const bridge = withoutComments(readFileSync(new URL('../src/ledger-spontaneous-bridge.ts', import.meta.url), 'utf8'));
  assert.doesNotMatch(bus, /\binTurnSpeechClaims\b|\bregisterInTurnClaim\b|\brevokeInTurnClaims?\b|\bisInTurnClaimed\b|\bclaimScope\b|\bconsumedInTurn\b/);
  assert.doesNotMatch(bridge, /\bclaimSpeechFor\b|\bspeechClaimed\b/);
});
