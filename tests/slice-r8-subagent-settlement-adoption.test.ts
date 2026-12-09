import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import {
  BackgroundTaskBus,
  DEFAULT_NATIVE_SPEECH_FALLBACK_MS,
  HANDED_OFF_PROGRESS_STAGE,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type { AttemptRef } from '../src/task-identity.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type {
  AgentAudioAnswer,
  AgentProvider,
  AnnounceMeta,
  BackgroundTaskReport,
} from '../src/providers.ts';
import type { AsyncDispatchTarget, HostSettledEvent } from '../src/session/types.ts';

type TaskRef = AttemptRef & { readonly targetId: string };

const QUERY = '请查一下这项外部资料';
const CHILD_A = 'r8-child-a';
const CHILD_B = 'r8-child-b';
const CHILD_C = 'r8-child-c';

function makeBus(
  t: TestContext,
  options: {
    readonly nativeSpeechFallbackMs?: number;
    readonly maxAsyncPending?: number;
    readonly runner?: BackgroundTaskRunner;
  } = {},
) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const clock = new VirtualClock();
  const reports: BackgroundTaskReport[] = [];
  const progressStages: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    runner: options.runner ?? { execute: async () => ({ text: '' }) },
    onReport: (report) => reports.push(report),
    onProgress: (event) => progressStages.push(event.stage),
    ...(options.maxAsyncPending === undefined ? {} : { maxAsyncPending: options.maxAsyncPending }),
    ...(options.nativeSpeechFallbackMs === undefined
      ? {}
      : { nativeSpeechFallbackMs: options.nativeSpeechFallbackMs }),
  });
  t.after(() => bus.dispose());
  return { ledger, clock, bus, reports, progressStages };
}

function adoptTarget(
  bus: BackgroundTaskBus,
  targetId: string,
  options: { readonly silent?: boolean; readonly query?: string } = {},
): TaskRef {
  const handle = bus.adoptDispatched(
    {
      query: options.query ?? QUERY,
      source: 'tool_call',
      ...(options.silent === true ? { silent: true } : {}),
    },
    {
      asyncTargetId: targetId,
      asyncChildId: targetId,
      asyncKind: 'continuable_subagent',
    },
  );
  assert.ok(handle.attemptId, '宿主移交必须建立可核对的 attempt');
  return { taskId: handle.taskId, attemptId: handle.attemptId, targetId };
}

function adoptFanout(
  ledger: InMemoryBackgroundTaskLedgerV2,
  bus: BackgroundTaskBus,
  targets: readonly AsyncDispatchTarget[],
): TaskRef[] {
  const handle = bus.adoptDispatched(
    { query: QUERY, source: 'tool_call' },
    { asyncDispatches: targets },
  );
  assert.ok(handle.attemptId, '扇出主任务必须建立 attempt');
  return targets.map((target) => refForTarget(ledger, target.targetId));
}

function refForTarget(ledger: InMemoryBackgroundTaskLedgerV2, targetId: string): TaskRef {
  const matches = ledger.list().flatMap((task) => task.attempts
    .filter((attempt) => attempt.binding?.asyncTargetId === targetId)
    .map((attempt) => ({ taskId: task.taskId, attemptId: attempt.attemptId, targetId })));
  assert.equal(matches.length, 1, `目标 ${targetId} 必须唯一绑定一个 attempt`);
  return matches[0]!;
}

function attemptOf(ledger: InMemoryBackgroundTaskLedgerV2, ref: TaskRef) {
  const attempt = ledger.get(ref.taskId)?.attempts.find((entry) => entry.attemptId === ref.attemptId);
  assert.ok(attempt, `账本缺少 ${ref.taskId}:${ref.attemptId}`);
  return attempt;
}

function progressMeta(targetId: string, noticeId = `progress-${targetId}`): AnnounceMeta {
  return {
    targetId,
    sourceKind: 'agent-message',
    noticeId,
    isProgress: true,
    evidences: [{
      targetId,
      kind: 'continuable_subagent',
      sourceKind: 'agent-message',
      noticeId,
      isProgress: true,
    }],
  };
}

function settledMeta(targetId: string, noticeId = `settled-${targetId}`): AnnounceMeta {
  return {
    targetId,
    sourceKind: 'subagent-settled',
    noticeId,
    isProgress: false,
    status: 'completed',
    evidences: [{
      targetId,
      kind: 'continuable_subagent',
      sourceKind: 'subagent-settled',
      noticeId,
      isProgress: false,
      status: 'completed',
    }],
  };
}

function batchMeta(targetIds: readonly string[], noticeId: string): AnnounceMeta {
  return {
    sourceKind: 'subagent-settled',
    isProgress: false,
    evidences: targetIds.map((targetId) => ({
      targetId,
      kind: 'continuable_subagent',
      sourceKind: 'subagent-settled',
      noticeId,
      isProgress: false,
      status: 'completed',
    })),
  };
}

function child(targetId: string): AsyncDispatchTarget {
  return { targetId, childId: targetId, kind: 'continuable_subagent' };
}

function turn(text: string, no = 1): TurnInput {
  return {
    text,
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 1_000,
    hasImage: false,
  };
}

function audioAnswer(transcript: string): AgentAudioAnswer {
  return {
    chunks: (async function* () { yield Buffer.from([1, 2]); })(),
    sampleRate: 24_000,
    transcript: () => transcript,
  };
}

function omniLane(prompts: Array<{ readonly prompt: string; readonly kind?: string }>): LiveAudioLane {
  return {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    enqueueSpeech(prompt, meta) {
      prompts.push({ prompt, ...(meta?.kind === undefined ? {} : { kind: meta.kind }) });
      return audioAnswer('Omni 前台播报');
    },
  };
}

async function drainBus(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await flush();
}

test('S8.1a progress keeps S7.2 non-settlement and its complete emotional speech outranks native detail', async (t) => {
  const { ledger, clock, bus, reports, progressStages } = makeBus(t);
  const ref = adoptTarget(bus, CHILD_A);
  const body = '这里是超过二十四字的完整进度正文，结尾内容必须在稍后的自动播报中保留。';
  const rawProgress = `[开心]${body}`;

  bus.ingestExternalAnnouncement(rawProgress, undefined, QUERY, CHILD_A, progressMeta(CHILD_A));

  assert.equal(attemptOf(ledger, ref).state, 'running', '进度消息不得推进 attempt 终态');
  assert.equal(ledger.outbox.listPending().length, 0, '进度消息不得进入 Outbox');
  assert.equal(reports.length, 0, '进度消息不得触发汇报');
  assert.deepEqual(progressStages, [HANDED_OFF_PROGRESS_STAGE, [...rawProgress].slice(0, 24).join('')]);

  assert.equal(bus.settleNativeExecution({
    targetId: CHILD_A,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '原生终局事件中的另一段简短描述。',
  }), true);
  assert.equal(ledger.outbox.listPending().length, 0, 'Phase A 同步返回时 Outbox 仍为空');
  assert.equal(reports.length, 0, 'Phase A 同步返回时不触发 onReport');
  assert.equal(clock.pending, 1, '存在可播报的缓存进度时必须登记一条回退计时器');

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS - 1);
  assert.equal(ledger.outbox.listPending().length, 0, '宽限期结束前不播报');
  assert.equal(reports.length, 0, '宽限期结束前不汇报');

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.sourceRefs, [{ taskId: ref.taskId, attemptId: ref.attemptId }]);
  assert.equal(pending[0]?.payload.speech, body);
  assert.equal(pending[0]?.payload.emotion, 'happy');
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, body, '汇报必须保留完整进度正文而非 24 字 stage');
  assert.equal(reports[0]?.emotion, 'happy');

  bus.ingestExternalAnnouncement('迟到的 Phase B 正文。', undefined, QUERY, CHILD_A, settledMeta(CHILD_A));
  assert.equal(ledger.outbox.listPending().length, 1, '定时回退后迟到的 Phase B 不得重复入队');
  assert.equal(reports.length, 1, '定时回退后迟到的 Phase B 不得重复汇报');
});

test('S8.1a the newest substantive progress replaces older text and the cache evicts FIFO beyond 64 attempts', async (t) => {
  const { ledger, clock, bus } = makeBus(t, { maxAsyncPending: 128 });
  const overwrite = adoptTarget(bus, 'r8-progress-overwrite');
  bus.ingestExternalAnnouncement('[开心]旧进度正文应该被新内容覆盖。', undefined, QUERY,
    overwrite.targetId, progressMeta(overwrite.targetId, 'old-progress'));
  const latest = '[得意]最新进度正文与完整语气应当同时保留。';
  bus.ingestExternalAnnouncement(latest, undefined, QUERY, overwrite.targetId,
    progressMeta(overwrite.targetId, 'new-progress'));
  assert.equal(bus.settleNativeExecution({
    targetId: overwrite.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '覆盖用原生 detail。',
  }), true);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);

  const refs = Array.from({ length: 65 }, (_, index) => adoptTarget(bus, `r8-cache-${index}`));
  for (const [index, ref] of refs.entries()) {
    bus.ingestExternalAnnouncement(`[惊讶]第${index}项进度缓存正文足够长。`, undefined, QUERY,
      ref.targetId, progressMeta(ref.targetId, `cache-${index}`));
  }
  assert.equal(bus.settleNativeExecution({
    targetId: refs[0]!.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '最早缓存已被 FIFO 淘汰。',
  }), true);
  assert.equal(bus.settleNativeExecution({
    targetId: refs[1]!.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '第二项缓存仍在 64 容量内。',
  }), true);
  assert.equal(bus.settleNativeExecution({
    targetId: refs[64]!.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '最新缓存优先于 detail。',
  }), true);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  const outbox = ledger.outbox.listPending();
  const payloadFor = (ref: TaskRef) => outbox.find((item) => item.sourceRefs.some((source) =>
    source.taskId === ref.taskId && source.attemptId === ref.attemptId))?.payload;
  assert.equal(payloadFor(overwrite)?.speech, latest.slice('[得意]'.length));
  assert.equal(payloadFor(overwrite)?.emotion, 'proud');
  assert.equal(payloadFor(refs[0]!)?.speech, '最早缓存已被 FIFO 淘汰。');
  assert.equal(payloadFor(refs[1]!)?.speech, '第1项进度缓存正文足够长。');
  assert.equal(payloadFor(refs[64]!)?.speech, '第64项进度缓存正文足够长。');
});

test('S8.1a progress keyed by explicit taskId also caches the unclipped active-attempt speech', async (t) => {
  const { ledger, clock, bus } = makeBus(t);
  const ref = adoptTarget(bus, 'r8-progress-task-id');
  const fullText = '[生气]显式 taskId 可以唯一指向活跃 attempt，完整正文会进入缓存。';
  bus.ingestExternalAnnouncement(fullText, undefined, QUERY, undefined, {
    taskId: ref.taskId,
    sourceKind: 'agent-message',
    isProgress: true,
  });
  assert.equal(attemptOf(ledger, ref).state, 'running');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(bus.settleNativeExecution({
    targetId: ref.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '不应覆盖显式身份缓存。',
  }), true);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, fullText.slice('[生气]'.length));
  assert.equal(ledger.outbox.listPending()[0]?.payload.emotion, 'angry');
});

test('S8.1b completed and failed native events fall back to clean detail after the default grace', async (t) => {
  for (const status of ['completed', 'failed'] as const) {
    await t.test(`${status} detail`, async (st) => {
      const { ledger, clock, bus, reports } = makeBus(st);
      const ref = adoptTarget(bus, `r8-detail-${status}`);
      const detail = `[平静]${status} 任务的原生 detail 必须清理情绪标签并完整播报。`;
      assert.equal(bus.settleNativeExecution({
        targetId: ref.targetId,
        kind: 'continuable_subagent',
        status,
        detail,
      }), true);
      assert.equal(ledger.outbox.listPending().length, 0);
      assert.equal(reports.length, 0);
      assert.equal(clock.pending, 1);

      await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
      assert.equal(ledger.outbox.listPending().length, 1);
      assert.equal(ledger.outbox.listPending()[0]?.payload.speech,
        `${status} 任务的原生 detail 必须清理情绪标签并完整播报。`);
      assert.equal(ledger.outbox.listPending()[0]?.payload.emotion, 'calm');
      assert.equal(reports.length, 1);
      assert.equal(reports[0]?.summary, ledger.outbox.listPending()[0]?.payload.speech);
    });
  }
});

test('S8.1b valid structured and bare task envelopes are stripped before fallback speech', async (t) => {
  for (const envelopeKind of ['structured', 'bare'] as const) {
    await t.test(`${envelopeKind} envelope`, async (st) => {
      const { ledger, clock, bus, reports } = makeBus(st);
      const ref = adoptTarget(bus, `r8-envelope-${envelopeKind}`);
      const body = `${envelopeKind} 信封中的干净正文。`;
      const detail = envelopeKind === 'structured'
        ? `【TASK_RESULT】\ntaskId=${ref.taskId}\nattemptId=${ref.attemptId}\nchildId=${ref.targetId}\nbody=[平静]${body}`
        : `taskId=${ref.taskId}\nattemptId=${ref.attemptId}\nchildId=${ref.targetId}\nbody=[平静]${body}`;
      assert.equal(bus.settleNativeExecution({
        targetId: ref.targetId,
        kind: 'continuable_subagent',
        status: 'completed',
        detail,
      }), true);

      await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
      const pending = ledger.outbox.listPending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.payload.speech, body);
      assert.doesNotMatch(pending[0]?.payload.speech ?? '', /taskId=|attemptId=/u);
      assert.equal(reports.length, 1);
      assert.equal(reports[0]?.summary, body);
      assert.doesNotMatch(reports[0]?.summary ?? '', /taskId=|attemptId=/u);
    });
  }
});

test('S8.1c Phase B before the grace deadline cancels the native fallback', async (t) => {
  const { ledger, clock, bus, reports } = makeBus(t);
  const ref = adoptTarget(bus, 'r8-phase-b-first');
  assert.equal(bus.settleNativeExecution({
    targetId: ref.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: 'Phase A detail.',
  }), true);
  assert.equal(clock.pending, 1);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS - 25);
  bus.ingestExternalAnnouncement('Phase B 自发轮的正文优先播报。', undefined, QUERY, ref.targetId,
    settledMeta(ref.targetId));

  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, 'Phase B 自发轮的正文优先播报。');
  assert.equal(reports.length, 1);
  assert.equal(clock.pending, 0, 'Phase B 正文入队时必须取消定时回退');
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 4);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);
});

test('S8.1c batch settlement skips an already-fallback-announced sibling and settles the remaining child', async (t) => {
  const { ledger, clock, bus, reports } = makeBus(t);
  const [a, b] = adoptFanout(ledger, bus, [child(CHILD_A), child(CHILD_B)]);
  assert.ok(a);
  assert.ok(b);
  assert.equal(bus.settleNativeExecution({
    targetId: CHILD_A,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: 'child-a fallback detail。',
  }), true);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [{ taskId: a.taskId, attemptId: a.attemptId }]);
  assert.equal(clock.pending, 0, '已执行的 child-a 回退计时器应被移除');

  assert.equal(bus.settleNativeExecution({
    targetId: CHILD_B,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: 'child-b Phase A detail。',
  }), true);
  assert.equal(clock.pending, 1);
  bus.ingestExternalAnnouncement('双目标 Phase B 公告正文。', undefined, QUERY, undefined,
    batchMeta([CHILD_A, CHILD_B], 'r8-batch-a-b'));

  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[0]?.sourceRefs, [{ taskId: a.taskId, attemptId: a.attemptId }]);
  assert.deepEqual(pending[1]?.sourceRefs, [{ taskId: b.taskId, attemptId: b.attemptId }]);
  assert.equal(pending[1]?.payload.speech, '双目标 Phase B 公告正文。');
  assert.equal(reports.length, 2);
  assert.equal(clock.pending, 0, '合批 Phase B 必须取消 child-b 的回退计时器');

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 4);
  assert.equal(ledger.outbox.listPending().length, 2, 'child-b 的已取消计时器不得二次播报');
  assert.equal(reports.length, 2);
  bus.ingestExternalAnnouncement('重复的全已播目标公告。', undefined, QUERY, undefined,
    batchMeta([CHILD_A, CHILD_B], 'r8-batch-a-b-duplicate'));
  assert.equal(ledger.outbox.listPending().length, 2);
  assert.equal(reports.length, 2);
});

test('S8.1b silent, empty, disabled, and malformed fallback inputs never synthesize speech', async (t) => {
  const cases: Array<{
    readonly name: string;
    readonly detail?: string;
    readonly silent?: boolean;
    readonly nativeSpeechFallbackMs?: number;
  }> = [
    { name: 'silent task', detail: '静默任务不得发声。', silent: true },
    { name: 'missing detail' },
    { name: 'blank detail', detail: ' \n  ' },
    { name: 'fallback disabled at zero', detail: '关闭回退。', nativeSpeechFallbackMs: 0 },
    { name: 'fallback disabled below zero', detail: '关闭回退。', nativeSpeechFallbackMs: -1 },
    { name: 'fallback disabled for NaN', detail: '关闭回退。', nativeSpeechFallbackMs: Number.NaN },
    {
      name: 'malformed structured envelope',
      detail: '【TASK_RESULT】\ntaskId=r8-invalid\nattemptId=\nchildId=bad\nbody=不得泄漏',
    },
    {
      name: 'malformed bare envelope',
      detail: 'taskId=r8-invalid\nattemptId=\nbody=不得泄漏 taskId=r8-invalid',
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (st) => {
      const { ledger, clock, bus, reports } = makeBus(st, {
        ...(scenario.nativeSpeechFallbackMs === undefined
          ? {}
          : { nativeSpeechFallbackMs: scenario.nativeSpeechFallbackMs }),
      });
      const ref = adoptTarget(bus, `r8-no-speech-${scenario.name}`, { silent: scenario.silent });
      assert.equal(bus.settleNativeExecution({
        targetId: ref.targetId,
        kind: 'continuable_subagent',
        status: 'completed',
        ...(scenario.detail === undefined ? {} : { detail: scenario.detail }),
      }), true);
      await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 8);
      assert.equal(ledger.outbox.listPending().length, 0);
      assert.equal(reports.length, 0);
      assert.equal(clock.pending, 0, '无有效播报内容或回退禁用时不应挂定时器');
    });
  }
});

test('S8.1a multi-target progress cannot be cached against the first evidence target', async (t) => {
  const { ledger, clock, bus } = makeBus(t);
  const [a, b] = adoptFanout(ledger, bus, [child(CHILD_A), child(CHILD_B)]);
  assert.ok(a);
  assert.ok(b);
  const progress = '[开心]这条多目标进度不能绑定到 evidences 第一项。';
  bus.ingestExternalAnnouncement(progress, undefined, QUERY, undefined, {
    sourceKind: 'agent-message',
    isProgress: true,
    evidences: [CHILD_A, CHILD_B].map((targetId) => ({
      targetId,
      kind: 'continuable_subagent' as const,
      sourceKind: 'agent-message' as const,
      isProgress: true,
    })),
  });
  assert.equal(attemptOf(ledger, a).state, 'running');
  assert.equal(attemptOf(ledger, b).state, 'running');
  for (const [targetId, detail] of [
    [CHILD_A, 'child-a 自己的 detail。'],
    [CHILD_B, 'child-b 自己的 detail。'],
  ] as const) {
    assert.equal(bus.settleNativeExecution({
      targetId,
      kind: 'continuable_subagent',
      status: 'completed',
      detail,
    }), true);
  }
  assert.equal(clock.pending, 2);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  assert.equal(pending.find((item) => item.sourceRefs.some((ref) => ref.taskId === a.taskId))?.payload.speech,
    'child-a 自己的 detail。');
  assert.equal(pending.find((item) => item.sourceRefs.some((ref) => ref.taskId === b.taskId))?.payload.speech,
    'child-b 自己的 detail。');
});

test('S8.3 dispose cancels a scheduled fallback without writing to the ledger', async (t) => {
  const { ledger, clock, bus, reports } = makeBus(t);
  const ref = adoptTarget(bus, 'r8-dispose');
  assert.equal(bus.settleNativeExecution({
    targetId: ref.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: 'dispose 前已准备回退的正文。',
  }), true);
  assert.equal(clock.pending, 1, '可播报的原生终态必须登记一条有界回退计时器');
  const nativeState = bus as unknown as {
    readonly nativeProgressSpeech?: Map<string, unknown>;
    readonly nativeSpeechFallbackTimers?: Map<string, unknown>;
  };
  assert.equal(nativeState.nativeSpeechFallbackTimers?.size ?? 0, 1);
  const ledgerSeq = ledger.ledgerSeq;

  bus.dispose();
  assert.equal(clock.pending, 0);
  assert.equal(nativeState.nativeSpeechFallbackTimers?.size ?? 0, 0);
  assert.equal(nativeState.nativeProgressSpeech?.size ?? 0, 0);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 4);
  assert.equal(ledger.ledgerSeq, ledgerSeq, '释放总线不得再写账本');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);
});

test('S8.3 cancellation clears cached progress before it can become a fallback', async (t) => {
  const { ledger, clock, bus, reports } = makeBus(t);
  const ref = adoptTarget(bus, 'r8-native-cancel');
  bus.ingestExternalAnnouncement('[开心]取消后不得用这条缓存进度播报。', undefined, QUERY,
    ref.targetId, progressMeta(ref.targetId));
  const nativeState = bus as unknown as { readonly nativeProgressSpeech?: Map<string, unknown> };
  assert.equal(nativeState.nativeProgressSpeech?.size ?? 0, 1);
  assert.equal(bus.cancelNativeExecution({
    targetId: ref.targetId,
    kind: 'continuable_subagent',
    reason: 'user_cancelled',
  }), true);
  assert.equal(attemptOf(ledger, ref).state, 'cancelled');
  assert.equal(nativeState.nativeProgressSpeech?.size ?? 0, 0);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 4);
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);

  const locallyCancelled = adoptTarget(bus, 'r8-local-cancel');
  bus.ingestExternalAnnouncement('[得意]本地取消确认后也不得播报缓存进度。', undefined, QUERY,
    locallyCancelled.targetId, progressMeta(locallyCancelled.targetId));
  assert.equal(nativeState.nativeProgressSpeech?.size ?? 0, 1);
  assert.equal(ledger.requestCancel(locallyCancelled.taskId, locallyCancelled.attemptId, 'user_cancelled'), true);
  ledger.confirmCancelled(locallyCancelled.taskId, locallyCancelled.attemptId, 'user_cancelled');
  assert.equal(nativeState.nativeProgressSpeech?.size ?? 0, 0);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 8);
  assert.equal(attemptOf(ledger, locallyCancelled).state, 'cancelled');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);
});

test('S8.2a fallbackDsh adopts host dispatches without [ASYNC] and keeps the foreground speech', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets = [CHILD_A, CHILD_B, CHILD_C].map(child);
  const replySpeech = '前台同步回复正文仍由 Omni 播报。';
  const inner: AgentProvider = {
    name: 'r8-fallback-host-dispatch',
    reply: async () => ({
      text: replySpeech,
      speech: replySpeech,
      asyncDispatched: false,
      asyncDispatches: targets,
    }),
  };
  const host = new LiveOrchestrator({ inner, ledger, log: () => {} });
  const prompts: Array<{ readonly prompt: string; readonly kind?: string }> = [];
  host.attachAudioLane(omniLane(prompts));
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => reports.push(report));
  t.after(() => host.dispose());

  const events = [];
  for await (const event of host.toEngine().respond(turn('请查一下三项外部资料'), new AbortController().signal)) {
    events.push(event);
  }
  assert.equal(ledger.list().length, 3, '主目标与两个扇出兄弟都必须被收编');
  assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.binding?.asyncTargetId), targets.map((target) => target.targetId));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.kind, 'announce');
  assert.match(prompts[0]?.prompt ?? '', /前台同步回复正文仍由 Omni 播报/u);
  assert.doesNotMatch(prompts[0]?.prompt ?? '', /我来查|我去处理|委派确认/u);
  assert.ok(events.some((event) => event.type === 'audio'), '前台文本必须确实经过 Omni 音频车道');
  assert.ok(events.some((event) => event.type === 'done' && event.speech === replySpeech));

  const hostBus = (host as unknown as { readonly bus: BackgroundTaskBus }).bus;
  for (const target of targets) {
    assert.equal(hostBus.settleNativeExecution({
      targetId: target.targetId,
      kind: target.kind,
      status: 'completed',
      detail: `${target.targetId} 的原生终局正文。`,
    }), true);
  }
  await new Promise<void>((resolve) => setTimeout(resolve, DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 80));
  assert.equal(ledger.outbox.listPending().length, 3);
  assert.equal(reports.length, 3);
  assert.deepEqual(new Set(ledger.outbox.listPending().map((item) => item.payload.speech)),
    new Set(targets.map((target) => `${target.targetId} 的原生终局正文。`)));
});

test('S8.2a pure [ASYNC] still speaks a delegation acknowledgement and adopts every target', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets = [CHILD_A, CHILD_B, CHILD_C].map(child);
  const inner: AgentProvider = {
    name: 'r8-pure-async',
    reply: async () => ({ text: '[ASYNC]', speech: '', asyncDispatched: true, asyncDispatches: targets }),
  };
  const host = new LiveOrchestrator({ inner, ledger, log: () => {} });
  const prompts: Array<{ readonly prompt: string; readonly kind?: string }> = [];
  host.attachAudioLane(omniLane(prompts));
  t.after(() => host.dispose());

  const events = [];
  for await (const event of host.toEngine().respond(turn('请异步查三项资料'), new AbortController().signal)) {
    events.push(event);
  }
  assert.equal(ledger.list().length, 3);
  assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.binding?.asyncTargetId), targets.map((target) => target.targetId));
  assert.deepEqual(prompts.map((entry) => entry.kind), ['ack']);
  assert.ok(events.some((event) => event.type === 'audio'));
});

test('S8.2b runTask adopts non-[ASYNC] multi-target handoff and native fallback settles every attempt', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const clock = new VirtualClock();
  const reports: BackgroundTaskReport[] = [];
  const targets = [CHILD_A, CHILD_B, CHILD_C].map(child);
  let executions = 0;
  const runner: BackgroundTaskRunner = {
    execute: async () => {
      executions += 1;
      return {
        text: '后台已经创建三个子任务。',
        speech: '不得作为同步结束句丢下已创建的三个子任务。',
        asyncDispatched: false,
        asyncDispatches: targets,
      };
    },
  };
  const bus = new BackgroundTaskBus({ ledger, clock, runner, onReport: (report) => reports.push(report) });
  t.after(() => bus.dispose());
  const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainBus();

  assert.equal(executions, 1);
  assert.equal(ledger.list().length, 3, '主任务及全部宿主扇出目标都必须绑定');
  assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.binding?.asyncTargetId), targets.map((target) => target.targetId));
  assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.state), ['running', 'running', 'running']);
  assert.equal(ledger.outbox.listPending().length, 0, '移交返回不应 finishOk 播报过渡句');
  assert.equal(reports.length, 0);
  assert.ok(handle.attemptId);

  for (const target of targets) {
    assert.equal(bus.settleNativeExecution({
      targetId: target.targetId,
      kind: target.kind,
      status: 'completed',
      detail: `${target.targetId} 的最终结果。`,
    }), true);
  }
  assert.equal(clock.pending, targets.length);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(ledger.outbox.listPending().length, 3);
  assert.equal(reports.length, 3);
});

test('S8.2b ordinary synchronous returns finish immediately and targetless [ASYNC] remains unknown', async (t) => {
  await t.test('ordinary synchronous return', async (st) => {
    const ledger = new InMemoryBackgroundTaskLedgerV2();
    const reports: BackgroundTaskReport[] = [];
    const bus = new BackgroundTaskBus({
      ledger,
      runner: { execute: async () => ({ text: '同步文本', speech: '普通同步任务已完成。' }) },
      onReport: (report) => reports.push(report),
    });
    st.after(() => bus.dispose());
    const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
    await drainBus();
    assert.equal(ledger.get(handle.taskId)?.attempts[0]?.state, 'completed');
    assert.equal(ledger.outbox.listPending().length, 1);
    assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '普通同步任务已完成。');
    assert.equal(reports.length, 1);
  });

  await t.test('async marker without a host target', async (st) => {
    const ledger = new InMemoryBackgroundTaskLedgerV2();
    const reports: BackgroundTaskReport[] = [];
    const unknownReasons: string[] = [];
    const unsubscribe = ledger.subscribe((events) => {
      for (const event of events) {
        if (event.type === 'attempt.unknown') {
          unknownReasons.push((event.payload as { readonly reason: string }).reason);
        }
      }
    });
    st.after(unsubscribe);
    const bus = new BackgroundTaskBus({
      ledger,
      runner: { execute: async () => ({ text: '[ASYNC]', speech: '', asyncDispatched: true }) },
      onReport: (report) => reports.push(report),
    });
    st.after(() => bus.dispose());
    const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
    await drainBus();
    assert.equal(ledger.get(handle.taskId)?.attempts[0]?.state, 'unknown');
    assert.deepEqual(unknownReasons, ['missing_async_target']);
    assert.equal(ledger.outbox.listPending().length, 0);
    assert.equal(reports.length, 0);
  });
});

test('S8.3 malformed or cross-attempt TASK_RESULT envelopes in progress and detail fail closed', async (t) => {
  const { ledger, clock, bus, reports, progressStages } = makeBus(t);
  const a = adoptTarget(bus, 'r8-env-guard-a');
  const b = adoptTarget(bus, 'r8-env-guard-b');
  assert.deepEqual(progressStages, [HANDED_OFF_PROGRESS_STAGE, HANDED_OFF_PROGRESS_STAGE]);
  progressStages.length = 0;

  // 畸形结构化信封进度：既不转发 stage 也不缓存
  bus.ingestExternalAnnouncement(
    '【TASK_RESULT】\ntaskId=bad\nattemptId=\nbody=不得泄漏',
    undefined,
    QUERY,
    a.targetId,
    progressMeta(a.targetId, 'bad-struct-progress'),
  );
  // 合法但跨 attempt 身份的结构化信封进度：不得缓存到 a 名下
  bus.ingestExternalAnnouncement(
    `【TASK_RESULT】\ntaskId=${b.taskId}\nattemptId=${b.attemptId}\nchildId=${b.targetId}\nbody=[开心]属于 b 的跨尝试正文。`,
    undefined,
    QUERY,
    a.targetId,
    progressMeta(a.targetId, 'cross-attempt-progress'),
  );
  assert.equal(progressStages.length, 0);

  // 原生 detail 若携带跨 attempt 结构化信封同样 fail-closed
  assert.equal(bus.settleNativeExecution({
    targetId: a.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: `【TASK_RESULT】\ntaskId=${b.taskId}\nattemptId=${b.attemptId}\nchildId=${b.targetId}\nbody=[平静]跨尝试 detail。`,
  }), true);
  assert.equal(clock.pending, 0);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 4);
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);
});

test('S8.1b out-of-bus continuation retry schedules and fires native speech fallback', async (t) => {
  const { ledger, clock, bus, reports } = makeBus(t);
  const first = ledger.create({ query: QUERY, source: 'tool_call', silent: false });
  ledger.start(first.taskId, first.attemptId);
  ledger.recordResult(
    first.taskId,
    first.attemptId,
    { attemptId: first.attemptId, status: 'failed', summary: '初次尝试失败' },
    { enqueue: false },
  );
  const retryRef = ledger.retry(first.taskId, 'user_retry');
  ledger.start(retryRef.taskId, retryRef.attemptId);
  ledger.bindHandoff(retryRef.taskId, retryRef.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: 'r8-retry-new-child',
    childId: 'r8-retry-new-child',
    delegated: true,
  });

  assert.equal(bus.settleNativeExecution({
    targetId: 'r8-retry-new-child',
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '[开心]总线外续作重试的原生终局结论。',
  }), true);
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(clock.pending, 1);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.sourceRefs, [{ taskId: retryRef.taskId, attemptId: retryRef.attemptId }]);
  assert.equal(pending[0]?.payload.speech, '总线外续作重试的原生终局结论。');
  assert.equal(pending[0]?.payload.emotion, 'happy');
  assert.equal(reports.length, 1);
});

test('S8.2a early subagent.finished during non-[ASYNC] fallbackDsh replays from unboundInbox on adoption', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets = [CHILD_A, CHILD_B].map(child);
  const replySpeech = '先告诉你已知部分，另外两条在后台跑。';
  let releaseReply!: () => void;
  const replyGate = new Promise<void>((resolve) => {
    releaseReply = resolve;
  });
  let enteredReply!: () => void;
  const replyStarted = new Promise<void>((resolve) => {
    enteredReply = resolve;
  });

  const inner: AgentProvider = {
    name: 'r8-fallback-early-settled',
    reply: async () => {
      enteredReply();
      await replyGate;
      return {
        text: replySpeech,
        speech: replySpeech,
        asyncDispatched: false,
        asyncDispatches: targets,
      };
    },
  };
  const host = new LiveOrchestrator({ inner, ledger, log: () => {} });
  const prompts: Array<{ readonly prompt: string; readonly kind?: string }> = [];
  host.attachAudioLane(omniLane(prompts));
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => reports.push(report));
  t.after(() => host.dispose());

  const turnPromise = (async () => {
    const out = [];
    for await (const event of host.toEngine().respond(turn('请查一下两项外部资料'), new AbortController().signal)) {
      out.push(event);
    }
    return out;
  })();
  await replyStarted;

  // 在 fallbackDsh 返回、adoptDispatched 尚未落盘之前，CHILD_A 的原生终局先到
  const hostBus = (host as unknown as { readonly bus: BackgroundTaskBus }).bus;
  assert.equal(hostBus.settleNativeExecution({
    targetId: CHILD_A,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '[平静]早到原生终局在收编后重放播报。',
  }), false);

  releaseReply();
  const events = await turnPromise;
  assert.ok(events.some((event) => event.type === 'done' && event.speech === replySpeech));
  assert.equal(ledger.list().length, 2);

  // CHILD_A 应已通过 unboundInbox 重放推进到 completed，CHILD_B 仍为 running
  const refA = refForTarget(ledger, CHILD_A);
  const refB = refForTarget(ledger, CHILD_B);
  assert.equal(attemptOf(ledger, refA).state, 'completed');
  assert.equal(attemptOf(ledger, refB).state, 'running');

  await new Promise<void>((resolve) => setTimeout(resolve, DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 80));
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '早到原生终局在收编后重放播报。');
  assert.equal(reports.length, 1);
});
