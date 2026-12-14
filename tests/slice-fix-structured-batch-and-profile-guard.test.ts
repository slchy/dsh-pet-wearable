import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import * as persona from '../src/persona.ts';
import type { BackgroundTaskReport, StructuredReportItem } from '../src/providers.ts';
import type { AnnounceEvidence } from '../src/session/types.ts';
import type { AttemptRef } from '../src/task-identity.ts';

interface Schema {
  readonly type?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly items?: Schema;
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
}

const { createVoiceReportTool } = await import(
  new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href
) as {
  createVoiceReportTool(): { readonly description: string; readonly parameters: Schema };
};

const FINISHED_NOTICE = /Background\s+subagent\s+<UUID>\s+finished/iu;
const FIRST_LINE = /首行|第一行|开头一行|first line/iu;
const RETURNED_ID = /(?:派发|调度|dispatch)[^。；\n]{0,30}(?:返回|return)[^。；\n]{0,30}(?:真实|实际|real|actual)[^。；\n]{0,15}\b(?:UUID|ID|childId|jobId)\b/iu;
const NO_INVENTED_IDS = /(?:严禁|禁止|不得|不要|不许|不能|不可|绝不|别)[^。；\n]{0,10}(?:编造|捏造|伪造|瞎填|虚构)|(?:never|do not)\s+(?:invent|fabricate|make up)/iu;
const PREFER_ENTRIES = /(?:优先|首选|prefer)[^。；\n]{0,35}\bentries\b|\bentries\b[^。；\n]{0,20}(?:优先|首选)/iu;

function assertNoticeSource(description: string): void {
  assert.match(description, FINISHED_NOTICE, '必须给出完成通知的真实 ID 格式');
  assert.match(description, FIRST_LINE, '必须指明 ID 在完成通知首行');
  assert.match(description, /抄写|照抄|原样|复制|提取|取自|copy|extract/iu);
  assert.match(description, NO_INVENTED_IDS);
}

test('S1 voice_report retains the strict schema and legacy items', () => {
  const { parameters } = createVoiceReportTool();
  assert.equal(parameters.additionalProperties, false);
  assert.deepEqual(parameters.required, []);
  const legacy = parameters.properties?.items;
  assert.equal(legacy?.type, 'array');
  assert.equal(legacy.items?.type, 'string');
  const entry = parameters.properties?.entries?.items;
  assert.equal(entry?.additionalProperties, false);
  assert.deepEqual(entry.required, ['speech']);
});

const tool = createVoiceReportTool();
const entriesSchema = tool.parameters.properties?.entries;
for (const [field, description] of [
  ['tool', tool.description],
  ['entries', entriesSchema?.description],
  ['source_ids', entriesSchema?.items?.properties?.source_ids?.description],
] as const) {
  test(`S1 voice_report ${field} guidance prefers entries and explains where to copy real IDs`, () => {
    assert.ok(description, `${field} 必须提供说明`);
    assertNoticeSource(description);
    assert.match(description, PREFER_ENTRIES);
    if (field !== 'source_ids') assert.match(description, /\bsource_ids\b/u);
  });
}

test('S1 Cordis personaSuffix maps each independent task to its own entry and real source_ids', () => {
  const profile = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8');
  const suffix = profile.match(/^([ \t]*)personaSuffix:[ \t]*\|[-+]?\r?\n((?:\1[ \t]+[^\r\n]*(?:\r?\n|$)|\r?\n)*)/mu)?.[2];
  assert.ok(suffix, 'Cordis 必须提供 personaSuffix');
  assertNoticeSource(suffix);
  assert.match(suffix, /\bsource_ids\b/u);
  assert.match(suffix, /独立(?:的)?(?:任务|查询)|(?:任务|查询)独立|independent tasks?/iu);
  assert.match(suffix, /(?:每(?:一)?[项个]|一[项个]|各自|each)[^。；\n]*\bentry\b/iu);
  assert.doesNotMatch(suffix, /宿主返回的\s*`?source_ids/u);
});

test('S1 headless callback rules use voice_report entries with real source_ids', () => {
  const instructions: unknown = Reflect.get(persona, 'VOICE_HEADLESS_PERSONA');
  const prompt = Array.isArray(instructions) ? instructions.join('\n') : instructions;
  assert.ok(typeof prompt === 'string', 'persona.ts 必须提供 VOICE_HEADLESS_PERSONA');
  assert.match(prompt, /回调|完成通知|callback/iu);
  assert.match(prompt, /\bvoice_report\b/u);
  assert.match(prompt, /\bentries\b/u);
  assert.match(prompt, /\bsource_ids\b/u);
  assert.ok(
    (FINISHED_NOTICE.test(prompt) && FIRST_LINE.test(prompt)) || RETURNED_ID.test(prompt),
    'source_ids 必须来自完成通知首行或派发返回的真实 ID',
  );
  assert.match(prompt, NO_INVENTED_IDS);
});

const FALLBACK_MS = 1_000;
const CHILD_A = 'child-a';
const CHILD_B = 'child-b';
const CHILD_C = 'child-c';
const A_DETAIL = '多敏尼克是后来的辅佐官。';
const A_PROGRESS = '后来接任辅佐官的是多敏尼克，他接替了博尔德克。';
const B_SPEECH = '旧辅佐官博尔德克：他是多敏尼克的前任。';

function makeBusHarness(t: TestContext) {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({
    processEpoch: 'structured-batch-test', now: () => clock.now(),
  });
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    nativeSpeechFallbackMs: FALLBACK_MS,
    runner: { execute: async () => ({ text: '' }) },
    onReport: (report) => reports.push(report),
  });
  t.after(() => bus.dispose());
  return { ledger, clock, bus, reports };
}

function dispatchBusTask(bus: BackgroundTaskBus, targetId: string, query: string): AttemptRef {
  const handle = bus.adoptDispatched({ query, source: 'tool_call' }, {
    asyncTargetId: targetId,
    asyncChildId: targetId,
    asyncKind: 'continuable_subagent',
  });
  assert.ok(handle.attemptId);
  return { taskId: handle.taskId, attemptId: handle.attemptId };
}

function attemptOf(ledger: InMemoryBackgroundTaskLedgerV2, ref: AttemptRef) {
  const attempt = ledger.get(ref.taskId)?.attempts.find((entry) => entry.attemptId === ref.attemptId);
  assert.ok(attempt, `账本缺少 ${ref.taskId}:${ref.attemptId}`);
  return attempt;
}

function nativeSettle(bus: BackgroundTaskBus, targetId: string, detail: string): void {
  assert.equal(bus.settleNativeExecution({
    targetId, kind: 'continuable_subagent', status: 'completed', detail,
  }), true);
}

function ingestBatch(
  bus: BackgroundTaskBus,
  speech: string,
  targets: readonly string[],
  reportItems: readonly StructuredReportItem[],
): void {
  const evidences: AnnounceEvidence[] = targets.map((targetId) => ({
    targetId,
    kind: 'continuable_subagent',
    sourceKind: 'subagent-settled',
    noticeId: `settled-${targetId}`,
    isProgress: false,
    status: 'completed',
  }));
  bus.ingestExternalAnnouncement(speech, undefined, undefined, undefined, { evidences, reportItems });
}

function makeNativeSiblings(t: TestContext, progress?: string) {
  const harness = makeBusHarness(t);
  const { bus, ledger, clock } = harness;
  const refA = dispatchBusTask(bus, CHILD_A, '查证多敏尼克的职务');
  const refB = dispatchBusTask(bus, CHILD_B, '查证博尔德克的职务');
  if (progress !== undefined) {
    bus.ingestExternalAnnouncement(progress, undefined, undefined, CHILD_A, {
      targetId: CHILD_A, sourceKind: 'agent-message', isProgress: true,
    });
  }
  nativeSettle(bus, CHILD_A, A_DETAIL);
  nativeSettle(bus, CHILD_B, '博尔德克是前任辅佐官。');
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.equal(clock.pending, 2);
  return { ...harness, refA, refB };
}

function assertAnnouncements(
  { ledger, reports }: ReturnType<typeof makeBusHarness>,
  expected: ReadonlyArray<{ readonly refs: readonly AttemptRef[]; readonly speech: string }>,
): void {
  const announcements = ledger.outbox.listAll();
  assert.deepEqual(announcements.map((entry) => ({
    refs: entry.sourceRefs, speech: entry.payload.speech,
  })), expected);
  assert.deepEqual(reports.map((report) => ({
    refs: report.sourceRefs, speech: report.summary, announceId: report.announceId,
  })), expected.map((entry, index) => ({ ...entry, announceId: announcements[index]?.announceId })));
}

test('S2 a child-b-only report delivers child-b and leaves omitted native child-a unclaimed', (t) => {
  const fixture = makeNativeSiblings(t);
  const { bus, ledger, clock, refA, refB } = fixture;
  ingestBatch(bus, B_SPEECH, [CHILD_A, CHILD_B], [{ speech: B_SPEECH, targetIds: [CHILD_B] }]);

  assert.equal(attemptOf(ledger, refB).speechEnqueued, true);
  assert.equal(attemptOf(ledger, refA).speechEnqueued ?? false, false);
  assertAnnouncements(fixture, [{ refs: [refB], speech: B_SPEECH }]);
  assert.equal(clock.pending, 1);
});

for (const [origin, progress, expectedSpeech] of [
  ['cached progress', A_PROGRESS, A_PROGRESS],
  ['native detail', undefined, A_DETAIL],
] as const) {
  test(`S2 omitted native child-a fallback delivers its own ${origin}`, async (t) => {
    const fixture = makeNativeSiblings(t, progress);
    const { bus, clock, refA, refB } = fixture;
    ingestBatch(bus, B_SPEECH, [CHILD_A, CHILD_B], [{ speech: B_SPEECH, targetIds: [CHILD_B] }]);

    await clock.runUntil(FALLBACK_MS + 1);
    assertAnnouncements(fixture, [
      { refs: [refB], speech: B_SPEECH },
      { refs: [refA], speech: expectedSpeech },
    ]);
  });
}

test('S2 a later child-a Phase B delivers before fallback and does not replay at expiry', async (t) => {
  const fixture = makeNativeSiblings(t);
  const { bus, clock, ledger, refA, refB } = fixture;
  ingestBatch(bus, B_SPEECH, [CHILD_A, CHILD_B], [{ speech: B_SPEECH, targetIds: [CHILD_B] }]);
  await clock.runUntil(FALLBACK_MS - 1);

  const speechA = '多敏尼克接任辅佐官，补充资料已核实。';
  ingestBatch(bus, speechA, [CHILD_A], [{ speech: speechA, targetIds: [CHILD_A] }]);
  const expected = [{ refs: [refB], speech: B_SPEECH }, { refs: [refA], speech: speechA }];
  assertAnnouncements(fixture, expected);
  assert.equal(attemptOf(ledger, refA).speechEnqueued, true);
  await clock.runUntil(FALLBACK_MS + 1);
  assertAnnouncements(fixture, expected);
});

test('S2 a mixed batch closes the omitted running target and preserves omitted native fallback', async (t) => {
  const fixture = makeNativeSiblings(t);
  const { bus, ledger, clock, refA, refB } = fixture;
  const refC = dispatchBusTask(bus, CHILD_C, '查证辅佐官的任期交接');
  assert.equal(attemptOf(ledger, refC).state, 'running');
  const batchSpeech = '博尔德克任职后完成了任期交接。';
  ingestBatch(bus, batchSpeech, [CHILD_A, CHILD_B, CHILD_C], [{ speech: B_SPEECH, targetIds: [CHILD_B] }]);

  assert.equal(attemptOf(ledger, refC).state, 'completed');
  assert.equal(attemptOf(ledger, refC).speechEnqueued, true);
  assert.equal(attemptOf(ledger, refA).speechEnqueued ?? false, false);
  const immediate = [{ refs: [refB], speech: B_SPEECH }, { refs: [refC], speech: batchSpeech }];
  assertAnnouncements(fixture, immediate);
  assert.equal(clock.pending, 1);

  await clock.runUntil(FALLBACK_MS + 1);
  assertAnnouncements(fixture, [...immediate, { refs: [refA], speech: A_DETAIL }]);
});

test('S2 an unattributed entry immediately covers the omitted native target', async (t) => {
  const fixture = makeNativeSiblings(t);
  const { bus, clock, refA, refB } = fixture;
  ingestBatch(bus, '整段回调正文。', [CHILD_A, CHILD_B], [
    { speech: 'A 结果', targetIds: [CHILD_A] }, { speech: 'B 结果' },
  ]);

  const expected = [{ refs: [refA], speech: 'A 结果' }, { refs: [refB], speech: 'B 结果' }];
  assertAnnouncements(fixture, expected);
  await clock.runUntil(FALLBACK_MS + 1);
  assertAnnouncements(fixture, expected);
});

test('S2 a batch with no matching targetIds still delivers one combined announcement', async (t) => {
  const fixture = makeNativeSiblings(t);
  const { bus, clock, refA, refB } = fixture;
  const speech = '多敏尼克与博尔德克的合批回调正文。';
  ingestBatch(bus, speech, [CHILD_A, CHILD_B], [
    { speech: '另一个任务的结果。', targetIds: [CHILD_C] },
  ]);

  const expected = [{ refs: [refA, refB], speech }];
  assertAnnouncements(fixture, expected);
  await clock.runUntil(FALLBACK_MS + 1);
  assertAnnouncements(fixture, expected);
});
