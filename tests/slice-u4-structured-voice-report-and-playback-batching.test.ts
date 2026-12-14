import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import {
  InMemoryAnnouncementOutbox,
} from '../src/announcement-outbox.ts';
import { AnnounceScheduler, type AnnounceItem } from '../src/app/announce-scheduler.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import {
  InMemoryBackgroundTaskLedgerV2,
  isAttemptSpeechPending,
  type BackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo, type TicketCoordinate } from '../src/causal.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-ledger-bridge.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { PlaybackDeliveryBinder } from '../src/playback-delivery-binder.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
  StructuredReportItem,
  TurnOutcomeReconciliation,
} from '../src/providers.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AnnounceEvidence } from '../src/session/types.ts';
import type { AttemptRef } from '../src/task-identity.ts';
import { createFakeSdkHarness, type FakeSdk } from './helpers/fake-sdk.ts';

interface Schema {
  readonly type?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly items?: Schema;
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
  readonly anyOf?: unknown;
  readonly oneOf?: unknown;
}

const { createVoiceReportTool } = await import(
  new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href
) as {
  createVoiceReportTool(): {
    readonly parameters: Schema;
    execute(args: unknown, exec: { concludeTurn(): void }): Promise<unknown>;
  };
};

test('U4-S1 voice_report declares two optional flat arrays with strict entry objects', () => {
  const { parameters } = createVoiceReportTool();
  assert.equal(parameters.type, 'object');
  assert.equal(parameters.additionalProperties, false);
  assert.deepEqual(parameters.required ?? [], []);
  const legacy = parameters.properties?.items;
  const entries = parameters.properties?.entries;
  assert.equal(legacy?.type, 'array');
  assert.equal(legacy.items?.type, 'string');
  assert.equal(entries?.type, 'array');
  const entry = entries.items;
  assert.equal(entry?.type, 'object');
  assert.equal(entry.additionalProperties, false);
  assert.deepEqual(entry.required, ['speech']);
  assert.deepEqual(Object.keys(entry.properties ?? {}).sort(), ['source_ids', 'speech']);
  assert.equal(entry.properties?.speech?.type, 'string');
  assert.equal(entry.properties?.source_ids?.type, 'array');
  assert.equal(entry.properties?.source_ids?.items?.type, 'string');
  for (const schema of [
    parameters,
    legacy.items,
    entry,
    entry.properties.speech,
    entry.properties.source_ids,
    entry.properties.source_ids.items,
  ]) {
    assert.equal(Object.hasOwn(schema, 'anyOf'), false);
    assert.equal(Object.hasOwn(schema, 'oneOf'), false);
  }
});

test('U4-S1 voice_report concludes once and normalizes structured speech and sources', async (t) => {
  const exec = { concludeTurn: t.mock.fn() };
  const result = await createVoiceReportTool().execute({
    entries: [
      { speech: '  明天北京有小雨。 ', source_ids: [' child-a ', '', 'child-a'] },
      { speech: '   ' },
      { speech: '上海航班取消了。', source_ids: ['child-b'] },
    ],
    emotion: '平静',
  }, exec);
  assert.equal(exec.concludeTurn.mock.callCount(), 1);
  assert.deepEqual(result, {
    ok: true,
    items: ['明天北京有小雨。', '上海航班取消了。'],
    entries: [
      { speech: '明天北京有小雨。', source_ids: ['child-a'] },
      { speech: '上海航班取消了。', source_ids: ['child-b'] },
    ],
    emotion: '平静',
  });
});

test('U4-S1 voice_report preserves the legacy result shape without entries', async (t) => {
  const tool = createVoiceReportTool();
  const legacy = { concludeTurn: t.mock.fn() };
  assert.deepEqual(await tool.execute({ items: ['旧条目一', '旧条目二'] }, legacy), {
    ok: true, items: ['旧条目一', '旧条目二'],
  });
  assert.equal(legacy.concludeTurn.mock.callCount(), 1);
});

test('U4-S1 voice_report prefers entries when both legacy and structured forms are supplied', async (t) => {
  const tool = createVoiceReportTool();
  const structured = { concludeTurn: t.mock.fn() };
  assert.deepEqual(await tool.execute({
    items: ['旧正文'], entries: [{ speech: ' 新正文 ', source_ids: ['', '  '] }],
  }, structured), { ok: true, items: ['新正文'], entries: [{ speech: '新正文' }] });
  assert.equal(structured.concludeTurn.mock.callCount(), 1);
});

for (const args of [
  {},
  { entries: [] },
  { entries: [{ speech: '   ' }] },
  { entries: [{ speech: '合法', extra: 1 }] },
  { entries: [{ speech: '合法', source_ids: [123] }] },
  { entries: [{ speech: '合法' }], items: 'not-array' },
  { entries: 'not-array' },
  { items: ['合法'], entries: [{ speech: 123 }] },
  { items: ['合法'], extra: true },
]) {
  test(`U4-S1 voice_report rejects ${JSON.stringify(args)} before concluding`, async (t) => {
    const exec = { concludeTurn: t.mock.fn() };
    await assert.rejects(async () => createVoiceReportTool().execute(args, exec), TypeError);
    assert.equal(exec.concludeTurn.mock.callCount(), 0);
  });
}

const SESSION = 'u4-session';
const FOREGROUND_ENTRIES = [
  { speech: '前台天气', source_ids: ['child-a', 'hallucinated'] },
  { speech: '纯闲聊', source_ids: ['hallucinated'] },
];
const FOREGROUND_ITEMS = [
  { speech: '前台天气', targetIds: ['child-a'] },
  { speech: '纯闲聊' },
];
const SPONTANEOUS_ENTRIES = [
  {
    speech: '天气结论',
    source_ids: ['child-a', 'fake-invented-id', 'task-00000000-0000-0000-0000-000000000001'],
  },
  { speech: '航班结论', source_ids: ['child-b', 'child-old', 'child-progress'] },
];
const SPONTANEOUS_ITEMS = [
  { speech: '天气结论', targetIds: ['child-a'] },
  { speech: '航班结论', targetIds: ['child-b'] },
];

function ticket(no = 1, gen = 0): TicketCoordinate {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

function openForeground(router: TurnRouter, turn: number): void {
  void router.armForeground({ no: asTurnNo(turn), gen: asTurnGen(1) }, '前台问题');
  router.noteTurnStart(turn, 1);
}

function catalog(router: TurnRouter, childId: string): void {
  router.observeHostFact({ type: 'subagent/catalog', data: { childId } }, SESSION, SESSION, 1);
}

function reportFrames(turn: number, payload: Record<string, unknown>) {
  const callId = `report-${turn}`;
  return {
    call: { turn, callId, name: 'voice_report', arguments: JSON.stringify(payload) },
    result: { turn, message: { toolCallId: callId }, meta: { kind: 'voice_report', ok: true, ...payload } },
  };
}

function submitReport(router: TurnRouter, turn: number, payload: Record<string, unknown>): boolean {
  const { call, result } = reportFrames(turn, payload);
  router.observeStructuredReport('tool/call', call);
  return router.observeStructuredReport('tool/result', result);
}

function hostNotice(turn: number, childId: string, kind = 'subagent-settled') {
  return { turn, id: `notice-${turn}-${childId}`, source: { kind, senderSessionId: childId } };
}

test('U4-S2 spontaneous announcements filter each entry against this turn’s terminal host evidence', () => {
  const router = new TurnRouter();
  openForeground(router, 1);
  catalog(router, 'child-old');
  router.noteTurnEnd(1, {}, false);
  router.finishForeground();

  router.consumeStatus('running', SESSION, SESSION);
  router.noteTurnStart(2, 1);
  for (const childId of ['child-a', 'child-b', 'child-progress']) {
    const kind = childId === 'child-progress' ? 'agent-message' : 'subagent-settled';
    router.observeAnnouncementSource({ type: 'user/message', data: hostNotice(2, childId, kind) }, SESSION, SESSION, 1);
  }
  assert.equal(submitReport(router, 2, {
    items: ['天气结论', '航班结论'], entries: SPONTANEOUS_ENTRIES,
  }), true);
  router.acceptAssistantText({ turn: 2 }, '迟到的自由文本');
  router.noteTurnEnd(2, {}, true);
  const announcements = router.consumeStatus('idle', SESSION, SESSION).filter((effect) => effect.type === 'announce');
  assert.equal(announcements.length, 1);
  const [announcement] = announcements;
  assert.ok(announcement);
  assert.equal(announcement.text, '天气结论\n航班结论');
  assert.deepEqual(announcement.evidences?.filter((item) => !item.isProgress).map((item) => item.targetId), [
    'child-a', 'child-b',
  ]);
  assert.deepEqual(announcement.reportItems, SPONTANEOUS_ITEMS);
});

test('U4-S2 foreground entries retain only previously registered host targets', () => {
  const router = new TurnRouter();
  openForeground(router, 1);
  catalog(router, 'child-a');
  router.noteTurnEnd(1, {}, false);
  router.finishForeground();
  router.beginAsk(1);
  openForeground(router, 2);
  assert.equal(submitReport(router, 2, { entries: FOREGROUND_ENTRIES }), true);
  assert.equal(router.view().assistantText, '前台天气\n纯闲聊');
  assert.deepEqual(router.view().reportItems, FOREGROUND_ITEMS);
});

test('U4-S2 malformed entries preserve the accepted report even with valid legacy items in the same payload', () => {
  const router = new TurnRouter();
  openForeground(router, 1);
  assert.equal(submitReport(router, 1, { items: ['已接受的条目'] }), true);
  const acceptedItems = router.view().reportItems;
  for (const badEntry of [null, { speech: '新正文', extra: true }, { speech: 42 }, { speech: '新正文', source_ids: [42] }]) {
    assert.equal(submitReport(router, 1, {
      items: ['不得回退的旧格式'], entries: [{ speech: '首条有效' }, badEntry],
    }), false, JSON.stringify(badEntry));
    assert.equal(router.view().assistantText, '已接受的条目');
    assert.deepEqual(router.view().reportItems, acceptedItems);
  }
  assert.deepEqual(acceptedItems, [{ speech: '已接受的条目' }]);
});

test('U4-S2 legacy items keep identical assistant text and acquire no source attribution', () => {
  const router = new TurnRouter();
  openForeground(router, 1);
  catalog(router, 'child-a');
  assert.equal(submitReport(router, 1, { items: ['条目一', '条目二'] }), true);
  assert.equal(router.view().assistantText, '条目一\n条目二');
  assert.deepEqual(router.view().reportItems, [{ speech: '条目一' }, { speech: '条目二' }]);
});

function emitReport(sdk: FakeSdk, sessionId: string, turn: number, payload: Record<string, unknown>): void {
  const { call, result } = reportFrames(turn, payload);
  sdk.event(sessionId, 'tool/call', call);
  sdk.event(sessionId, 'tool/result', result);
}

test('U4-S2 DshSession.ask and VoiceAgent.reply preserve foreground reportItems', async (t) => {
  const { session, plans } = createFakeSdkHarness(t, { prefix: 'slice-u4-foreground-' });
  const agent = new VoiceAgent(session);
  for (const [turn, prompt] of [[1, '前台问题'], [2, '哥刚才说：\n前台问题']] as const) {
    plans.set(prompt, {
      turn,
      text: '迟到的自由文本',
      emit(sdk, sessionId) {
        sdk.event(sessionId, 'subagent/catalog', { childId: 'child-a' });
        emitReport(sdk, sessionId, turn, { items: ['前台天气', '纯闲聊'], entries: FOREGROUND_ENTRIES });
      },
    });
  }
  const answer = await session.ask('前台问题');
  const reply = await agent.reply('前台问题');
  assert.equal(answer.text, '前台天气\n纯闲聊');
  assert.deepEqual({ session: answer.reportItems, agent: reply.reportItems }, {
    session: FOREGROUND_ITEMS, agent: FOREGROUND_ITEMS,
  });
});

test('U4-S2 DshSession spontaneous reportItems reach VoiceAgent.setAnnouncer', async (t) => {
  const { session, plans, latestSdk } = createFakeSdkHarness(t, { prefix: 'slice-u4-spontaneous-' });
  const agent = new VoiceAgent(session);
  const announcer = t.mock.fn((speech: string, emotion?: string, meta?: Parameters<AgentAnnouncer>[2]) => {});
  agent.setAnnouncer(announcer);
  assert.ok(session.onAnnounce);
  const deliveredReports: Array<readonly [string, AnnounceEvidence | undefined, readonly AnnounceEvidence[] | undefined, readonly StructuredReportItem[] | undefined]> = [];
  const originalOnAnnounce = session.onAnnounce;
  session.onAnnounce = (speech, evidence, evidences, reportItems) => {
    deliveredReports.push([speech, evidence, evidences, reportItems]);
    originalOnAnnounce?.(speech, evidence, evidences, reportItems);
  };
  plans.set('初始化', {
    turn: 1,
    text: '已就绪',
    emit(sdk, sessionId) { sdk.event(sessionId, 'subagent/catalog', { childId: 'child-old' }); },
  });
  const { sessionId } = await session.ask('初始化');
  assert.ok(sessionId);
  const sdk = latestSdk();
  sdk.start(sessionId, 2);
  sdk.event(sessionId, 'user/message', hostNotice(2, 'child-a'));
  sdk.event(sessionId, 'user/message', hostNotice(2, 'child-b'));
  emitReport(sdk, sessionId, 2, { items: ['天气结论', '航班结论'], entries: SPONTANEOUS_ENTRIES, emotion: '平静' });
  sdk.finishTurn(sessionId, 2, '迟到的自由文本');

  assert.equal(deliveredReports.length, 1);
  assert.equal(announcer.mock.callCount(), 1);
  const [, emotion, meta] = announcer.mock.calls[0]!.arguments;
  assert.equal(emotion, 'calm');
  assert.deepEqual(meta?.evidences?.map((item) => item.targetId), ['child-a', 'child-b']);
  assert.deepEqual({ session: deliveredReports[0]?.[3], agent: meta?.reportItems }, {
    session: SPONTANEOUS_ITEMS, agent: SPONTANEOUS_ITEMS,
  });
});

const PROCESS_EPOCH = 'u4-test-epoch';

function makeLedger() {
  return new InMemoryBackgroundTaskLedgerV2({ processEpoch: PROCESS_EPOCH, now: () => 100 });
}

function createTask(
  ledger: BackgroundTaskLedgerV2,
  id: string,
  targetId: string,
  state: 'running' | 'settled' = 'settled',
): AttemptRef {
  const ref = ledger.create({
    taskId: `task-${id}`,
    attemptId: `attempt-${id}`,
    query: `Task ${id} query`,
    source: 'dsh_background',
    silent: false,
    atMs: 10,
  });
  ledger.start(ref.taskId, ref.attemptId, 20);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: targetId,
    childId: targetId,
    delegated: true,
  }, 30);
  if (state === 'settled') {
    ledger.recordResult(ref.taskId, ref.attemptId, {
      attemptId: ref.attemptId,
      status: 'completed',
      summary: `Task ${id} native result`,
      query: `Task ${id} query`,
    }, { enqueue: false, atMs: 40 });
  }
  return ref;
}

function evidence(targetId: string, noticeId: string): AnnounceEvidence {
  return {
    targetId,
    kind: 'continuable_subagent',
    sourceKind: 'subagent-settled',
    noticeId,
    isProgress: false,
    status: 'completed',
  };
}

function makeBusHarness(t: TestContext) {
  const ledger = makeLedger();
  const clock = new VirtualClock();
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    runner: { execute: async () => ({ text: '' }) },
    onReport: (report) => reports.push(report),
  });
  t.after(() => bus.dispose());
  return { ledger, clock, bus, reports };
}

function nativeSettle(bus: BackgroundTaskBus, targetId: string): void {
  assert.equal(bus.settleNativeExecution({
    targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: `${targetId} native detail`,
  }), true);
}

function dispatchBusTask(bus: BackgroundTaskBus, id: string, targetId: string): AttemptRef {
  const handle = bus.adoptDispatched({ query: `Task ${id} query`, source: 'tool_call' }, {
    asyncTargetId: targetId,
    asyncChildId: targetId,
    asyncKind: 'continuable_subagent',
  });
  assert.ok(handle.taskId);
  assert.ok(handle.attemptId);
  return { taskId: handle.taskId, attemptId: handle.attemptId };
}

function structuredBatchMeta(entries: readonly StructuredReportItem[], targets: readonly string[]) {
  return {
    evidences: targets.map((targetId, index) => evidence(targetId, `notice-${index}-${targetId}`)),
    reportItems: entries,
  };
}

test('U4-S3 two settled targets create independent Outbox entries and replay idempotently', (t) => {
  const { ledger, bus, reports } = makeBusHarness(t);
  const refA = dispatchBusTask(bus, 'A', 'child-a');
  const refB = dispatchBusTask(bus, 'B', 'child-b');
  nativeSettle(bus, 'child-a');
  nativeSettle(bus, 'child-b');
  const meta = structuredBatchMeta([
    { speech: '明天北京有小雨。', targetIds: ['child-a'] },
    { speech: '上海航班取消了。', targetIds: ['child-b'] },
  ], ['child-a', 'child-b']);
  bus.ingestExternalAnnouncement('两项核实结果。', undefined, undefined, undefined, meta);

  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map((entry) => ({
    refs: entry.sourceRefs, speech: entry.payload.speech, query: entry.payload.query,
  })), [
    { refs: [refA], speech: '明天北京有小雨。', query: 'Task A query' },
    { refs: [refB], speech: '上海航班取消了。', query: 'Task B query' },
  ]);
  assert.equal(new Set(reports.map((report) => report.announceId)).size, 2);
  assert.equal(reports.length, 2);
  bus.ingestExternalAnnouncement('两项核实结果。', undefined, undefined, undefined, meta);
  assert.equal(ledger.outbox.listAll().length, 2);
  assert.equal(reports.length, 2);
});

test('U4-S3 an already claimed structured item does not block its unclaimed sibling', (t) => {
  const { ledger, bus, reports } = makeBusHarness(t);
  const refA = dispatchBusTask(bus, 'claimed-A', 'child-a');
  const refB = dispatchBusTask(bus, 'free-B', 'child-b');
  nativeSettle(bus, 'child-a');
  nativeSettle(bus, 'child-b');
  ledger.outbox.enqueue({ sourceRefs: [refA], payload: { speech: '先前已认领' } });
  bus.ingestExternalAnnouncement('两项结果。', undefined, undefined, undefined, structuredBatchMeta([
    { speech: 'A 结果', targetIds: ['child-a'] },
    { speech: 'B 结果', targetIds: ['child-b'] },
  ], ['child-a', 'child-b']));

  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map((entry) => entry.sourceRefs), [[refA], [refB]]);
  assert.deepEqual(reports.map((report) => report.sourceRefs), [[refB]]);
  assert.deepEqual(reports.map((report) => report.summary), ['B 结果']);
});

test('U4-S3 unattributed structured speech covers settled targets without omission', (t) => {
  const { ledger, bus, reports } = makeBusHarness(t);
  const refA = dispatchBusTask(bus, 'partial-A', 'child-a');
  const refB = dispatchBusTask(bus, 'partial-B', 'child-b');
  nativeSettle(bus, 'child-a');
  nativeSettle(bus, 'child-b');
  bus.ingestExternalAnnouncement('整段兜底文本。', undefined, undefined, undefined, structuredBatchMeta([
    { speech: '北京有小雨。', targetIds: ['child-a'] },
    { speech: '上海航班取消了。' },
  ], ['child-a', 'child-b']));

  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map((entry) => ({ refs: entry.sourceRefs, speech: entry.payload.speech })), [
    { refs: [refA], speech: '北京有小雨。' },
    { refs: [refB], speech: '上海航班取消了。' },
  ]);
  assert.deepEqual(reports.map((report) => report.sourceRefs), [[refA], [refB]]);
});

test('U4-S3 unattributed structured and legacy speech keep one N:1 Outbox entry', (t) => {
  const { ledger, bus, reports } = makeBusHarness(t);
  const refA = dispatchBusTask(bus, 'legacy-A', 'child-a');
  const refB = dispatchBusTask(bus, 'legacy-B', 'child-b');
  nativeSettle(bus, 'child-a');
  nativeSettle(bus, 'child-b');
  bus.ingestExternalAnnouncement('两项核实结论。', undefined, undefined, undefined, structuredBatchMeta([
    { speech: '第一条。' },
    { speech: '第二条。' },
  ], ['child-a', 'child-b']));

  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [refA, refB]);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '两项核实结论。');
  assert.equal(reports.length, 1);
});

test('U4-S3 a single matching structured item overrides legacy callback text', (t) => {
  const { ledger, bus } = makeBusHarness(t);
  const ref = dispatchBusTask(bus, 'single-target', 'child-a');
  nativeSettle(bus, 'child-a');
  bus.ingestExternalAnnouncement('整段 legacy callback。', undefined, 'Task single-target query', 'child-a', {
    targetId: 'child-a',
    evidences: [evidence('child-a', 'single-notice')],
    reportItems: [{ speech: '与 child-a 对应的单条结论。', targetIds: ['child-a'] }],
  });
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [ref]);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '与 child-a 对应的单条结论。');
});

test('U4-S3 a single target without a matching item keeps the legacy callback body', (t) => {
  const { ledger, bus } = makeBusHarness(t);
  const ref = dispatchBusTask(bus, 'single-fallback', 'child-a');
  nativeSettle(bus, 'child-a');
  bus.ingestExternalAnnouncement('整段 legacy callback。', undefined, 'Task single-fallback query', 'child-a', {
    targetId: 'child-a',
    evidences: [evidence('child-a', 'fallback-notice')],
    reportItems: [{ speech: '没有来源的条目。' }],
  });
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [ref]);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '整段 legacy callback。');
});

test('U4-S3 a single target without reportItems keeps the legacy callback body', (t) => {
  const { ledger, bus } = makeBusHarness(t);
  const ref = dispatchBusTask(bus, 'single-no-structured', 'child-a');
  nativeSettle(bus, 'child-a');
  bus.ingestExternalAnnouncement('整段 legacy callback。', undefined, 'Task single-no-structured query', 'child-a', {
    targetId: 'child-a',
    evidences: [evidence('child-a', 'no-structured-notice')],
  });
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [ref]);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '整段 legacy callback。');
});

function foregroundReply(reportItems: readonly StructuredReportItem[]): AgentReplyView {
  const speech = reportItems.map((item) => item.speech).join('\n');
  return { text: speech, speech, reportItems };
}

function turnInput(no: number): TurnInput {
  return {
    text: '北京今天的天气怎么样？',
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    ticket: { no: asTurnNo(no), gen: asTurnGen(1) },
  };
}

function foregroundFixture(t: TestContext) {
  const ledger = makeLedger();
  const refA = createTask(ledger, 'foreground-A', 'child-a');
  const refB = createTask(ledger, 'foreground-B', 'child-b');
  const refC = createTask(ledger, 'foreground-C', 'child-c', 'running');
  const announcementB = ledger.outbox.enqueue({
    sourceRefs: [refB],
    payload: { speech: '航班取消了。', query: 'Task foreground-B query' },
    requireUnclaimed: true,
  });
  const reports: BackgroundTaskReport[] = [];
  const native = { settled: null as ((event: { readonly targetId: string; readonly kind: 'continuable_subagent'; readonly status: 'completed'; readonly detail: string }) => void) | null };
  const inner: AgentProvider = {
    name: 'u4-foreground-inner',
    reply: async () => foregroundReply([
      { speech: '北京有小雨。', targetIds: ['child-a'] },
      { speech: '航班取消了。', targetIds: ['child-b'] },
      { speech: '还没查完的假绑定。', targetIds: ['child-c'] },
      { speech: '纯闲聊无源。' },
    ]),
    setNativeSettledHandler(callback) { native.settled = callback as typeof native.settled; },
  };
  const live = new LiveOrchestrator({ inner, ledger, now: () => 100 });
  const clock = new VirtualClock();
  let floor = false;
  const replayedIds: string[] = [];
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => floor,
    shouldSkipAnnounce: (item) => live.shouldSkipBackgroundReport(item),
    speakAnnounce: async (item) => {
      if (item.announceId !== undefined) replayedIds.push(item.announceId);
      return 'defer';
    },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  live.setTaskReporter((report) => {
    reports.push(report);
    scheduler.enqueue({
      speech: report.summary,
      taskId: report.taskId,
      announceId: report.announceId,
      sourceRefs: report.sourceRefs,
      resumeFront: report.resumeFront,
    });
  });
  t.after(() => { scheduler.dispose(); live.dispose(); });
  return {
    ledger,
    live,
    scheduler,
    reports,
    replayedIds,
    setFloor(value: boolean) { floor = value; },
    refA,
    refB,
    refC,
    announcementB,
    native,
  };
}

async function runForegroundFallback(live: LiveOrchestrator, no: number): Promise<void> {
  const events = [];
  for await (const event of live.toEngine().respond(turnInput(no), new AbortController().signal)) events.push(event);
  assert.equal(events.some((event) => event.type === 'done'), true);
}

function reconciliation(coordinate: TicketCoordinate, complete: boolean): TurnOutcomeReconciliation {
  return {
    ticket: coordinate,
    inject: complete ? 'spoken' : 'none',
    truncated: !complete,
    endedAtMs: 100,
    heardMs: complete ? 3000 : 0,
    totalAudioMs: complete ? 3000 : 0,
    generationComplete: true,
  };
}

for (const zeroAudio of [false, true]) {
  test(`U4-S4 Live fallbackDsh binds eligible structured refs (${zeroAudio ? 'zero audio' : 'complete playback'})`, async (t) => {
    const fixture = foregroundFixture(t);
    const phaseA = fixture.ledger.get(fixture.refA.taskId);
    const attemptA = phaseA?.attempts.find((attempt) => attempt.attemptId === fixture.refA.attemptId);
    assert.ok(phaseA && attemptA);
    assert.equal(isAttemptSpeechPending(phaseA, attemptA, fixture.ledger.processEpoch), true);
    assert.equal(fixture.ledger.outbox.get(fixture.announcementB.announceId)?.status, 'pending');
    await runForegroundFallback(fixture.live, 1);
    const pending = fixture.ledger.outbox.listPending();
    assert.equal(pending.length, 2);
    assert.deepEqual(pending.map((entry) => entry.sourceRefs), [[fixture.refB], [fixture.refA]]);
    assert.equal(fixture.ledger.outbox.listAll().some((entry) => entry.sourceRefs.some((ref) => ref.taskId === fixture.refC.taskId)), false);
    assert.equal(fixture.ledger.outbox.listAll().some((entry) => entry.payload.speech === '纯闲聊无源。'), false);
    assert.equal(fixture.ledger.outbox.listAll().filter((entry) => entry.announceId === fixture.announcementB.announceId).length, 1);
    assert.deepEqual(fixture.reports.map((report) => report.sourceRefs), [[fixture.refA], [fixture.refB]]);
    const boundPhaseA = fixture.ledger.get(fixture.refA.taskId)?.attempts.find((attempt) => attempt.attemptId === fixture.refA.attemptId);
    assert.equal(boundPhaseA?.speechEnqueued, true);
    assert.ok(fixture.native.settled);
    fixture.native.settled({
      targetId: 'child-a', kind: 'continuable_subagent', status: 'completed', detail: '迟到的原生终局',
    });
    assert.equal(fixture.ledger.outbox.listAll().filter((entry) => entry.sourceRefs.some((ref) => ref.taskId === fixture.refA.taskId)).length, 1);

    fixture.live.reconcileTurnOutcome(reconciliation(ticket(1, 1), !zeroAudio));
    assert.deepEqual(pending.map((entry) => fixture.ledger.outbox.get(entry.announceId)?.status),
      zeroAudio ? ['pending', 'pending'] : ['delivered', 'delivered']);
    fixture.setFloor(true);
    await fixture.scheduler.flush();
    assert.equal(fixture.scheduler.pendingCount, zeroAudio ? 2 : 0);
    assert.deepEqual(fixture.replayedIds, zeroAudio ? [fixture.reports[0]!.announceId] : []);
  });
}

function cascadeFixture(t: TestContext) {
  const ledger = makeLedger();
  const refA = createTask(ledger, 'cascade-A', 'child-a');
  const refB = createTask(ledger, 'cascade-B', 'child-b');
  const refC = createTask(ledger, 'cascade-C', 'child-c', 'running');
  const announcementB = ledger.outbox.enqueue({
    sourceRefs: [refB], payload: { speech: '航班取消了。' }, requireUnclaimed: true,
  });
  const projected: string[] = [];
  const bridge = new CascadeLedgerBridge({
    ledger,
    inner: { name: 'u4-cascade-inner', reply: async () => ({ text: '', speech: '' }) },
  });
  bridge.setAnnouncer((speech, _emotion, meta) => { projected.push(`${meta?.announceId}:${speech}`); });
  t.after(() => bridge.dispose());
  return { ledger, bridge, refA, refB, refC, announcementB, projected };
}

for (const complete of [true, false]) {
  test(`U4-S4 Cascade structured binding settles eligible pending items (${complete ? 'complete' : 'zero audio'})`, (t) => {
    const fixture = cascadeFixture(t);
    const results = fixture.bridge.bindStructuredForegroundReport(ticket(), {
      emotion: 'calm',
      reportItems: [
        { speech: '北京有小雨。', targetIds: ['child-a'] },
        { speech: '航班取消了。', targetIds: ['child-b'] },
        { speech: '还没查完的假绑定。', targetIds: ['child-c'] },
        { speech: '纯闲聊无源。' },
      ],
    });
    assert.equal(results.length, 2);
    assert.deepEqual(results.map((entry) => entry.sourceRefs), [[fixture.refA], [fixture.refB]]);
    assert.equal(fixture.ledger.outbox.listAll().length, 2);
    assert.equal(fixture.projected.length, 2);
    fixture.bridge.reconcileTurnOutcome(reconciliation(ticket(), complete));
    assert.deepEqual(results.map((entry) => fixture.ledger.outbox.get(entry.announceId)?.status),
      complete ? ['delivered', 'delivered'] : ['pending', 'pending']);
    assert.equal(fixture.ledger.outbox.get(fixture.announcementB.announceId)?.status, complete ? 'delivered' : 'pending');
  });
}

for (const complete of [false, true]) {
  test(`U4-S4 multi-item PlaybackDeliveryBinder settles conservatively (${complete ? 'complete' : 'interrupted'})`, () => {
    const outbox = new InMemoryAnnouncementOutbox();
    const announcementA = outbox.enqueue({ payload: { speech: 'A 的完整原文，一直完整保留。' } });
    const announcementB = outbox.enqueue({ payload: { speech: 'B 的完整原文，也一直完整保留。' } });
    const binder = new PlaybackDeliveryBinder();
    binder.bind(ticket(), [
      {
        announceId: announcementA.announceId,
        remainingText: announcementA.payload.speech,
        spokenText: '跨条目合并后的整轮转写远长于 A 和 B 任一条目。',
      },
      {
        announceId: announcementB.announceId,
        remainingText: announcementB.payload.speech,
        spokenText: '跨条目合并后的整轮转写远长于 A 和 B 任一条目。',
      },
    ]);
    binder.settle({
      ticket: ticket(),
      inject: complete ? 'spoken' : 'none',
      truncated: !complete,
      endedAtMs: 100,
      heardMs: complete ? 4000 : 2500,
      totalAudioMs: 4000,
      generationComplete: complete,
    }, outbox);
    assert.deepEqual([announcementA, announcementB].map((entry) => ({
      status: outbox.get(entry.announceId)?.status,
      remainingText: outbox.get(entry.announceId)?.remainingText,
    })), complete ? [
      { status: 'delivered', remainingText: undefined },
      { status: 'delivered', remainingText: undefined },
    ] : [
      { status: 'pending', remainingText: announcementA.payload.speech },
      { status: 'pending', remainingText: announcementB.payload.speech },
    ]);
  });
}

function schedulerHarness(t: TestContext) {
  const clock = new VirtualClock();
  const played: AnnounceItem[] = [];
  let floor = false;
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => floor,
    speakAnnounce: async (item) => { played.push(item); return 'spoken'; },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  t.after(() => scheduler.dispose());
  return { scheduler, played, setFloor(value: boolean) { floor = value; } };
}

test('U4-S5 resumeFront queues ahead of ordinary speech', async (t) => {
  const ordinary = schedulerHarness(t);
  ordinary.scheduler.enqueue({ speech: '普通 C', announceId: 'C' });
  ordinary.scheduler.enqueue({ speech: '续播 B', announceId: 'B', resumeFront: true });
  ordinary.setFloor(true);
  await ordinary.scheduler.flush();
  assert.deepEqual(ordinary.played.map((item) => item.announceId), ['B', 'C']);
});

test('U4-S5 resumeFront remains behind items for an active priority pin', async (t) => {
  const pinned = schedulerHarness(t);
  assert.equal(pinned.scheduler.promote('task-P', 30_000), true);
  pinned.scheduler.enqueue({ speech: '普通 C', announceId: 'C' });
  pinned.scheduler.enqueue({ speech: '续播 B', announceId: 'B', resumeFront: true });
  pinned.scheduler.enqueue({ speech: '优先 P', taskId: 'task-P', announceId: 'P' });
  pinned.setFloor(true);
  await pinned.scheduler.flush();
  assert.deepEqual(pinned.played.map((item) => item.announceId), ['P', 'B', 'C']);
});

test('U4-S5 three-item Outbox playback resumes B before C and never replays delivered A', async (t) => {
  const { ledger, clock, bus } = makeBusHarness(t);
  const refA = dispatchBusTask(bus, 'resume-A', 'target-A');
  const refB = dispatchBusTask(bus, 'resume-B', 'target-B');
  const refC = dispatchBusTask(bus, 'resume-C', 'target-C');
  for (const targetId of ['target-A', 'target-B', 'target-C']) nativeSettle(bus, targetId);
  bus.ingestExternalAnnouncement('A、B、C 三项独立结论。', undefined, undefined, undefined, structuredBatchMeta([
    { speech: 'A 的独立报告。', targetIds: ['target-A'] },
    { speech: 'B 的独立报告。', targetIds: ['target-B'] },
    { speech: 'C 的独立报告。', targetIds: ['target-C'] },
  ], ['target-A', 'target-B', 'target-C']));
  const [announcementA, announcementB, announcementC] = ledger.outbox.listPending();
  assert.ok(announcementA);
  assert.ok(announcementB);
  assert.ok(announcementC);
  assert.deepEqual([announcementA.sourceRefs, announcementB.sourceRefs, announcementC.sourceRefs], [
    [refA], [refB], [refC],
  ]);
  const live = new LiveOrchestrator({
    inner: { name: 'u4-resume-inner', reply: async () => ({ text: '', speech: '' }) },
    ledger,
    now: () => 100,
  });
  const playbackOrder: string[] = [];
  const reports: BackgroundTaskReport[] = [];
  let floor = false;
  let bPlayCount = 0;
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    enqueueSpeech: (prompt) => ({
      chunks: (async function* () { yield Buffer.from([1, 2]); })(),
      sampleRate: 24_000,
      transcript: () => prompt.includes('B 的独立报告')
        ? 'B 的独立报告。'
        : prompt.includes('A 的独立报告')
          ? 'A 的独立报告。'
          : 'C 的独立报告。',
    }),
  };
  live.attachAudioLane(lane);
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => floor,
    allowTtsFallback: false,
    speakAnnounce: async (item) => {
      playbackOrder.push(item.announceId ?? '');
      const result = await live.speakBackgroundReport({
        speech: item.speech,
        taskId: item.taskId,
        announceId: item.announceId,
        sourceRefs: item.sourceRefs,
        query: item.query,
      }, async (answer) => {
        if (item.announceId === announcementB.announceId) bPlayCount += 1;
        if (item.announceId === announcementB.announceId && bPlayCount === 1) {
          floor = false;
          return {
            spokenBytes: 2,
            interrupted: true,
            explicitPause: true,
            spokenMs: 2500,
            totalMs: 4000,
            transcript: 'B 的独立报告。',
          };
        }
        return {
          spokenBytes: 2,
          interrupted: false,
          spokenMs: 4000,
          totalMs: 4000,
          transcript: answer.transcript(),
        };
      });
      return result;
    },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    shouldSkipAnnounce: (item) => live.shouldSkipBackgroundReport(item),
    onAnnounceOutcome: (item, outcome) => item.announceId === undefined
      ? undefined
      : ledger.outbox.recordAttempt(item.announceId, outcome, clock.now()),
    log: () => {},
  });
  live.setTaskReporter((report) => {
    reports.push(report);
    scheduler.enqueue({
      speech: report.summary,
      taskId: report.taskId,
      announceId: report.announceId,
      sourceRefs: report.sourceRefs,
      query: report.query,
      resumeFront: report.resumeFront,
      verbatim: true,
    });
  });
  t.after(() => { scheduler.dispose(); live.dispose(); });
  for (const announcement of [announcementA, announcementB, announcementC]) {
    scheduler.enqueue({
      speech: announcement.payload.speech,
      taskId: announcement.sourceRefs[0]?.taskId,
      announceId: announcement.announceId,
      sourceRefs: announcement.sourceRefs,
      query: announcement.payload.query,
      verbatim: true,
    });
  }
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  floor = true;
  await scheduler.flush();
  assert.deepEqual(playbackOrder, [announcementA.announceId, announcementB.announceId]);
  assert.deepEqual([announcementA, announcementB, announcementC].map((entry) => ledger.outbox.get(entry.announceId)?.status), [
    'delivered', 'partially_delivered', 'pending',
  ]);
  assert.equal(ledger.outbox.get(announcementB.announceId)?.remainingText, announcementB.payload.speech);
  assert.equal(ledger.outbox.get(announcementC.announceId)?.status, 'pending');

  const resumed = live.resumePartialAnnouncement();
  assert.equal(resumed?.announceId, announcementB.announceId);
  assert.equal(reports.at(-1)?.resumeFront, true);
  floor = true;
  await scheduler.flush();
  assert.deepEqual(playbackOrder, [
    announcementA.announceId,
    announcementB.announceId,
    announcementB.announceId,
    announcementC.announceId,
  ]);
  assert.deepEqual([announcementA, announcementB, announcementC].map((entry) => ledger.outbox.get(entry.announceId)?.status), [
    'delivered', 'delivered', 'delivered',
  ]);
});
