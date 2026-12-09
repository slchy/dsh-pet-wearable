import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import {
  BACKEND_FAILURE_SPEECH,
  classifyBackendError,
} from '../src/backend-error.ts';
import {
  BackgroundTaskBus,
  DEFAULT_NATIVE_SPEECH_FALLBACK_MS,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  enqueueNativeFailureFallback,
  settleNativeCandidateToLedger,
} from '../src/ledger-spontaneous-bridge.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { BackgroundTaskReport } from '../src/providers.ts';
import { DshError, type HostSettledEvent } from '../src/session/types.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const QUERY = '查一下这项后台资料';

interface FixtureOptions {
  readonly nativeSpeechFallbackMs?: number;
  readonly runner?: BackgroundTaskRunner;
}

function makeFixture(t: TestContext, options: FixtureOptions = {}) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const clock = new VirtualClock();
  const reports: BackgroundTaskReport[] = [];
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const logs: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    runner: options.runner ?? { execute: async () => ({ text: '' }) },
    onReport: (report) => reports.push(report),
    onLifecycle: (event) => lifecycle.push(event),
    log: (line) => logs.push(line),
    ...(options.nativeSpeechFallbackMs === undefined
      ? {}
      : { nativeSpeechFallbackMs: options.nativeSpeechFallbackMs }),
  });
  t.after(() => bus.dispose());
  return { ledger, clock, bus, reports, lifecycle, logs };
}

function adoptTarget(
  bus: BackgroundTaskBus,
  targetId: string,
  options: { readonly silent?: boolean; readonly query?: string } = {},
): AttemptRef & { readonly targetId: string } {
  const handle = bus.adoptDispatched(
    {
      query: options.query ?? QUERY,
      source: options.silent === true ? 'memory_silent' : 'tool_call',
      ...(options.silent === true ? { silent: true } : {}),
    },
    {
      asyncTargetId: targetId,
      asyncChildId: targetId,
      asyncKind: 'continuable_subagent',
    },
  );
  assert.ok(handle.attemptId);
  return { taskId: handle.taskId, attemptId: handle.attemptId, targetId };
}

function attemptOf(ledger: InMemoryBackgroundTaskLedgerV2, ref: AttemptRef) {
  const attempt = ledger.get(ref.taskId)?.attempts.find((entry) => entry.attemptId === ref.attemptId);
  assert.ok(attempt, `账本缺少 attempt ${ref.taskId}:${ref.attemptId}`);
  return attempt;
}

function failedMeta(targetId: string, noticeId = `failed-${targetId}`) {
  return {
    targetId,
    sourceKind: 'subagent-settled' as const,
    noticeId,
    isProgress: false,
    status: 'failed' as const,
    evidences: [{
      targetId,
      kind: 'continuable_subagent' as const,
      sourceKind: 'subagent-settled' as const,
      noticeId,
      isProgress: false,
      status: 'failed' as const,
    }],
  };
}

function batchFailedMeta(targetIds: readonly string[], noticeId: string) {
  return {
    sourceKind: 'subagent-settled' as const,
    isProgress: false,
    evidences: targetIds.map((targetId) => ({
      targetId,
      kind: 'continuable_subagent' as const,
      sourceKind: 'subagent-settled' as const,
      noticeId,
      isProgress: false,
      status: 'failed' as const,
    })),
  };
}

function progressMeta(targetId: string) {
  return {
    targetId,
    sourceKind: 'agent-message' as const,
    noticeId: `progress-${targetId}`,
    isProgress: true,
    evidences: [{
      targetId,
      kind: 'continuable_subagent' as const,
      sourceKind: 'agent-message' as const,
      noticeId: `progress-${targetId}`,
      isProgress: true,
    }],
  };
}

async function drainBus(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await setImmediate();
}

function settleFailed(
  ledger: InMemoryBackgroundTaskLedgerV2,
  ref: AttemptRef & { readonly targetId: string },
  detail: string,
  options: Parameters<typeof settleNativeCandidateToLedger>[2] = {},
) {
  return settleNativeCandidateToLedger(ledger, {
    targetId: ref.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail,
  }, options);
}

test('S2-1 structured DshError fields and codes determine the stable category', async (t) => {
  const cases: Array<{
    readonly name: string;
    readonly error: unknown;
    readonly category: keyof typeof BACKEND_FAILURE_SPEECH;
  }> = [
    {
      name: '402 and insufficient balance',
      error: new DshError('billing rejected', {
        status: 402,
        remoteCode: 'insufficient_balance',
      }),
      category: 'billing_quota',
    },
    {
      name: 'remote balance code',
      error: new DshError('request rejected', { remoteCode: 'insufficient_balance' }),
      category: 'billing_quota',
    },
    {
      name: '429 and rate limit code',
      error: new DshError('busy', { status: 429, remoteCode: 'rate_limit_exceeded' }),
      category: 'rate_limit',
    },
    {
      name: 'remote rate limit code',
      error: new DshError('busy', { remoteCode: 'rate_limit_exceeded' }),
      category: 'rate_limit',
    },
    {
      name: 'timeout kind',
      error: new DshError('wait expired', { kind: 'timeout' }),
      category: 'timeout',
    },
    {
      name: '504 timeout status',
      error: new DshError('gateway timeout', { status: 504 }),
      category: 'timeout',
    },
    {
      name: '408 timeout status',
      error: new DshError('request timeout', { status: 408 }),
      category: 'timeout',
    },
    {
      name: 'disconnected kind',
      error: new DshError('closed', { kind: 'disconnected' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'not ready kind',
      error: new DshError('not ready', { kind: 'not_ready' }),
      category: 'upstream_unavailable',
    },
    {
      name: '502 upstream status',
      error: new DshError('bad gateway', { status: 502 }),
      category: 'upstream_unavailable',
    },
    {
      name: '503 upstream status',
      error: new DshError('unavailable', { status: 503 }),
      category: 'upstream_unavailable',
    },
    {
      name: '500 upstream status',
      error: new DshError('server failure', { status: 500 }),
      category: 'upstream_unavailable',
    },
    {
      name: '599 upstream status',
      error: new DshError('server failure', { status: 599 }),
      category: 'upstream_unavailable',
    },
    {
      name: 'connection refused code',
      error: Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'connection reset code',
      error: Object.assign(new Error('connect failed'), { code: 'ECONNRESET' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'DNS unavailable code',
      error: Object.assign(new Error('DNS lookup failed'), { code: 'EAI_AGAIN' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'DNS missing code',
      error: Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'network timeout code',
      error: Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'stable timeout code',
      error: new DshError('wait expired', { code: 'DSH_TIMEOUT' }),
      category: 'timeout',
    },
    {
      name: 'stable disconnected code',
      error: new DshError('host disconnected', { code: 'DSH_DISCONNECTED' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'stable not-ready code',
      error: new DshError('host not ready', { code: 'DSH_NOT_READY' }),
      category: 'upstream_unavailable',
    },
    {
      name: 'AbortError name',
      error: Object.assign(new Error('request stopped'), { name: 'AbortError' }),
      category: 'cancelled',
    },
    {
      name: 'abort code',
      error: Object.assign(new Error('request stopped'), { code: 'ABORT_ERR' }),
      category: 'cancelled',
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      const classified = classifyBackendError(scenario.error);
      assert.equal(classified.category, scenario.category);
      assert.equal(classified.userSpeech, BACKEND_FAILURE_SPEECH[scenario.category]);
      assert.ok(classified.rawDetail.length > 0, 'structured errors retain the raw detail');
    });
  }

  await t.test('structured fields override contradictory message text', () => {
    const structuredBilling = classifyBackendError(new DshError('timeout wording', {
      kind: 'timeout',
      status: 402,
      remoteCode: 'insufficient_balance',
    }));
    assert.equal(structuredBilling.category, 'billing_quota');
    assert.equal(structuredBilling.status, 402);
    assert.equal(structuredBilling.remoteCode, 'insufficient_balance');
    assert.ok(structuredBilling.rawDetail.includes('timeout wording'));
  });
});

test('S2-1 nested causes, text fallback, and defensive inputs produce safe Chinese speech', async (t) => {
  await t.test('nested DshError fields are recognized', () => {
    const nestedDsh = classifyBackendError(new Error('wrapper', {
      cause: new DshError('inner host failure', { status: 402, remoteCode: 'insufficient_balance' }),
    }));
    assert.equal(nestedDsh.category, 'billing_quota');
    assert.equal(nestedDsh.status, 402);
    assert.equal(nestedDsh.remoteCode, 'insufficient_balance');
  });

  await t.test('nested error codes are recognized', () => {
    const nestedCode = classifyBackendError(new Error('wrapper', {
      cause: Object.assign(new Error('socket closed'), { code: 'ECONNREFUSED' }),
    }));
    assert.equal(nestedCode.category, 'upstream_unavailable');
  });

  const textCases: Array<{
    readonly detail: string | Error;
    readonly category: keyof typeof BACKEND_FAILURE_SPEECH;
  }> = [
    {
      detail: 'API error 402: Insufficient Balance (request_id=req_abc123)',
      category: 'billing_quota',
    },
    { detail: 'HTTP 429 Too Many Requests', category: 'rate_limit' },
    { detail: '502 Bad Gateway', category: 'upstream_unavailable' },
    { detail: 'fetch failed: ECONNRESET', category: 'upstream_unavailable' },
    { detail: 'request timed out after 30s', category: 'timeout' },
    { detail: 'operation aborted', category: 'cancelled' },
    { detail: new Error('boom'), category: 'unknown' },
  ];

  for (const scenario of textCases) {
    await t.test(`text fallback: ${String(scenario.detail)}`, () => {
      const classified = classifyBackendError(scenario.detail);
      assert.equal(classified.category, scenario.category);
      assert.equal(classified.userSpeech, BACKEND_FAILURE_SPEECH[scenario.category]);
      assert.match(classified.userSpeech, /[\u3400-\u9fff]/u);
      if (scenario.category === 'billing_quota') {
        assert.equal(classified.rawDetail, scenario.detail);
        assert.doesNotMatch(classified.userSpeech, /request_id|Insufficient Balance|402/u);
      }
    });
  }

  await t.test('ordinary errors and defensive values use unknown safely', () => {
    const unknown = classifyBackendError(new Error('boom'));
    assert.equal(unknown.userSpeech, '刚才那个任务没跑成，稍后可以再让我试一次。');

    const circular: { cause?: unknown } = {};
    circular.cause = circular;
    for (const input of [null, undefined, 42, circular]) {
      assert.doesNotThrow(() => classifyBackendError(input));
      assert.equal(classifyBackendError(input).category, 'unknown');
      assert.equal(classifyBackendError(input).userSpeech, BACKEND_FAILURE_SPEECH.unknown);
    }
  });
});

test('S2-2 finishErr uses classified Chinese speech and retains raw diagnostic detail', async (t) => {
  const rawDetail = '402 Insufficient Balance request_id=req_999';
  const runner: BackgroundTaskRunner = {
    async execute() {
      throw new DshError(rawDetail, {
        kind: 'turn_error',
        status: 402,
        remoteCode: 'insufficient_balance',
      });
    },
  };
  const { ledger, bus, reports } = makeFixture(t, { runner });
  const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainBus();

  const [announcement] = ledger.outbox.listPending();
  assert.ok(announcement);
  assert.deepEqual({
    speech: announcement.payload.speech,
    summary: reports[0]?.summary,
    storedSummary: ledger.get(handle.taskId)?.attempts[0]?.result?.summary,
  }, {
    speech: BACKEND_FAILURE_SPEECH.billing_quota,
    summary: BACKEND_FAILURE_SPEECH.billing_quota,
    storedSummary: BACKEND_FAILURE_SPEECH.billing_quota,
  });
  assert.doesNotMatch(announcement.payload.speech, /request_id|Insufficient Balance/u);
  assert.equal(reports.length, 1);
});

test('S2-2 failed lifecycle events and logs retain raw detail and structured diagnostics', async (t) => {
  const rawDetail = '402 Insufficient Balance request_id=req_999';
  const runner: BackgroundTaskRunner = {
    async execute() {
      throw new DshError(rawDetail, {
        kind: 'turn_error',
        status: 402,
        remoteCode: 'insufficient_balance',
      });
    },
  };
  const { bus, lifecycle, logs } = makeFixture(t, { runner });
  const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainBus();
  const failure = lifecycle.find((event) => event.type === 'failed' && event.taskId === handle.taskId);
  assert.ok(failure?.type === 'failed');
  assert.equal(failure.error, rawDetail);
  const diagnosticLog = logs.join('\n');
  assert.ok(diagnosticLog.includes(rawDetail));
  assert.ok(diagnosticLog.includes('billing_quota'));
  assert.ok(diagnosticLog.includes('402'));
  assert.ok(diagnosticLog.includes('insufficient_balance'));
});

test('S2-2 ordinary errors use the unknown speech contract', async (t) => {
  const unknown = makeFixture(t, {
    runner: { async execute() { throw new Error('boom'); } },
  });
  const ordinaryHandle = unknown.bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainBus();
  assert.deepEqual({
    speech: unknown.ledger.outbox.listPending()[0]?.payload.speech,
    reportSummary: unknown.reports[0]?.summary,
    storedSummary: unknown.ledger.get(ordinaryHandle.taskId)?.attempts[0]?.result?.summary,
  }, {
    speech: BACKEND_FAILURE_SPEECH.unknown,
    reportSummary: '刚才那个任务没跑成，稍后可以再让我试一次。',
    storedSummary: BACKEND_FAILURE_SPEECH.unknown,
  });
});

test('S2-2 a silent billing failure does not enqueue or deliver', async (t) => {
  const silent = makeFixture(t, {
    runner: {
      async execute() {
        throw new DshError('402 insufficient balance', {
          status: 402,
          remoteCode: 'insufficient_balance',
        });
      },
    },
  });
  silent.bus.dispatch({ query: '静默保存', source: 'memory_silent', silent: true });
  await drainBus();
  assert.equal(silent.ledger.outbox.listPending().length, 0);
  assert.equal(silent.reports.length, 0);
});

test('S2-3 native failed settlement classifies backend detail after the fallback grace', async (t) => {
  const detailFixture = makeFixture(t);
  const detailRef = adoptTarget(detailFixture.bus, 's2-native-billing');
  assert.equal(detailFixture.bus.settleNativeExecution({
    targetId: detailRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '402 Insufficient Balance request_id=req_native_1',
  }), true);
  assert.equal(detailFixture.ledger.outbox.listPending().length, 0);
  assert.equal(detailFixture.reports.length, 0);
  assert.equal(detailFixture.clock.pending, 1);
  await detailFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(detailFixture.ledger.outbox.listPending().length, 1);
  assert.equal(detailFixture.ledger.outbox.listPending()[0]?.payload.speech,
    BACKEND_FAILURE_SPEECH.billing_quota);
  assert.doesNotMatch(detailFixture.ledger.outbox.listPending()[0]!.payload.speech, /request_id/u);
  assert.equal(detailFixture.reports[0]?.summary, BACKEND_FAILURE_SPEECH.billing_quota);
});

test('S2-3 missing, empty, and malformed failed details synthesize unknown speech', async (t) => {
  const cases: Array<{ readonly name: string; readonly detail?: string }> = [
    { name: 'missing detail' },
    { name: 'empty detail', detail: '' },
    { name: 'malformed envelope', detail: '【TASK_RESULT】malformed request_id=req_native_bad' },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (st) => {
      const fixture = makeFixture(st);
      const ref = adoptTarget(fixture.bus, `s2-native-unknown-${scenario.name}`);
      const event: HostSettledEvent = {
        targetId: ref.targetId,
        kind: 'continuable_subagent',
        status: 'failed',
        ...(scenario.detail === undefined ? {} : { detail: scenario.detail }),
      };
      assert.equal(fixture.bus.settleNativeExecution(event), true);
      assert.equal(fixture.clock.pending, 1);
      await fixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
      assert.equal(fixture.ledger.outbox.listPending().length, 1);
      assert.equal(fixture.ledger.outbox.listPending()[0]?.payload.speech,
        BACKEND_FAILURE_SPEECH.unknown);
      assert.equal(fixture.reports[0]?.summary, BACKEND_FAILURE_SPEECH.unknown);
      assert.doesNotMatch(fixture.ledger.outbox.listPending()[0]!.payload.speech, /request_id/u);
    });
  }
});

test('S2-3 failed fallback ignores cached progress speech', async (t) => {
  const progressFixture = makeFixture(t);
  const progressRef = adoptTarget(progressFixture.bus, 's2-native-progress');
  progressFixture.bus.ingestExternalAnnouncement(
    '正在检索词条',
    undefined,
    QUERY,
    progressRef.targetId,
    progressMeta(progressRef.targetId),
  );
  assert.equal(progressFixture.ledger.outbox.listPending().length, 0);
  assert.equal(progressFixture.bus.settleNativeExecution({
    targetId: progressRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: 'HTTP 429 Too Many Requests',
  }), true);
  await progressFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(progressFixture.ledger.outbox.listPending()[0]?.payload.speech,
    BACKEND_FAILURE_SPEECH.rate_limit);
  assert.notEqual(progressFixture.ledger.outbox.listPending()[0]?.payload.speech, '正在检索词条');
});

test('S2-3 a single Phase B failure body cancels its fallback timer and wins', async (t) => {
  const phaseBFixture = makeFixture(t);
  const phaseBRef = adoptTarget(phaseBFixture.bus, 's2-native-phase-b');
  assert.equal(phaseBFixture.bus.settleNativeExecution({
    targetId: phaseBRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '402 Insufficient Balance',
  }), true);
  assert.equal(phaseBFixture.clock.pending, 1);
  const phaseBSpeech = 'Phase B 已返回的失败正文。';
  phaseBFixture.bus.ingestExternalAnnouncement(
    phaseBSpeech,
    undefined,
    QUERY,
    phaseBRef.targetId,
    failedMeta(phaseBRef.targetId),
  );
  assert.equal(phaseBFixture.ledger.outbox.listPending().length, 1);
  assert.equal(phaseBFixture.ledger.outbox.listPending()[0]?.payload.speech, phaseBSpeech);
  assert.equal(phaseBFixture.reports.length, 1);
  assert.equal(phaseBFixture.reports[0]?.summary, phaseBSpeech);
  assert.equal(phaseBFixture.clock.pending, 0);
  await phaseBFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  assert.equal(phaseBFixture.ledger.outbox.listPending().length, 1);
  assert.equal(phaseBFixture.reports.length, 1);
});

test('S2-3 an N:1 Phase B failure body cancels each fallback timer and wins once', async (t) => {
  const batchFixture = makeFixture(t);
  const firstBatchRef = adoptTarget(batchFixture.bus, 's2-native-batch-first');
  const secondBatchRef = adoptTarget(batchFixture.bus, 's2-native-batch-second');
  for (const ref of [firstBatchRef, secondBatchRef]) {
    assert.equal(batchFixture.bus.settleNativeExecution({
      targetId: ref.targetId,
      kind: 'continuable_subagent',
      status: 'failed',
      detail: '402 Insufficient Balance',
    }), true);
  }
  assert.equal(batchFixture.clock.pending, 2);
  const batchSpeech = '两项后台任务的 Phase B 失败正文。';
  batchFixture.bus.ingestExternalAnnouncement(
    batchSpeech,
    undefined,
    QUERY,
    firstBatchRef.targetId,
    batchFailedMeta(
      [firstBatchRef.targetId, secondBatchRef.targetId],
      's2-native-batch-final',
    ),
  );
  assert.equal(batchFixture.ledger.outbox.listPending().length, 1);
  assert.equal(batchFixture.ledger.outbox.listPending()[0]?.payload.speech, batchSpeech);
  assert.equal(batchFixture.ledger.outbox.listPending()[0]?.sourceRefs.length, 2);
  assert.equal(batchFixture.reports.length, 1);
  assert.equal(batchFixture.reports[0]?.summary, batchSpeech);
  assert.equal(batchFixture.clock.pending, 0);
  await batchFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  assert.equal(batchFixture.ledger.outbox.listPending().length, 1);
  assert.equal(batchFixture.reports.length, 1);
});

test('S2-3 silent and disabled failures stay unannounced while completed empty details stay timer-free', async (t) => {
  const silentFixture = makeFixture(t);
  const silentRef = adoptTarget(silentFixture.bus, 's2-native-silent', { silent: true });
  assert.equal(silentFixture.bus.settleNativeExecution({
    targetId: silentRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '402 Insufficient Balance',
  }), true);
  assert.equal(silentFixture.clock.pending, 0);
  await silentFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  assert.equal(silentFixture.ledger.outbox.listPending().length, 0);
  assert.equal(silentFixture.reports.length, 0);

  const disabledFixture = makeFixture(t, { nativeSpeechFallbackMs: 0 });
  const disabledRef = adoptTarget(disabledFixture.bus, 's2-native-disabled');
  assert.equal(disabledFixture.bus.settleNativeExecution({
    targetId: disabledRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '402 Insufficient Balance',
  }), true);
  assert.equal(disabledFixture.clock.pending, 0);
  await disabledFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  assert.equal(disabledFixture.ledger.outbox.listPending().length, 0);

  const completedFixture = makeFixture(t);
  const completedRef = adoptTarget(completedFixture.bus, 's2-native-completed-empty');
  assert.equal(completedFixture.bus.settleNativeExecution({
    targetId: completedRef.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '',
  }), true);
  assert.equal(completedFixture.clock.pending, 0);
  await completedFixture.clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  assert.equal(completedFixture.ledger.outbox.listPending().length, 0);
  assert.equal(completedFixture.reports.length, 0);
});

test('S2-4 failed candidates enqueue one classified pending announcement with the refined query', (t) => {
  const { ledger, bus } = makeFixture(t);
  const ref = adoptTarget(bus, 's2-ledger-refined', {
    query: '原始多问合并查询字符串',
  });
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: ref.targetId,
    childId: ref.targetId,
    delegated: true,
    refinedQuery: 'binding 精化查询',
  });
  const settled = settleFailed(ledger, ref, '429 Too Many Requests request_id=x', {
    queryOverride: 'attempt.result.query 优先查询',
  });
  assert.equal(settled.kind, 'recorded');
  assert.equal(ledger.outbox.listPending().length, 0, 'Phase A does not enqueue speech');

  const announcement = enqueueNativeFailureFallback(
    ledger,
    { taskId: ref.taskId, attemptId: ref.attemptId },
    '429 Too Many Requests request_id=x',
  );
  assert.ok(announcement);
  assert.equal(announcement.status, 'pending');
  assert.equal(announcement.payload.speech, BACKEND_FAILURE_SPEECH.rate_limit);
  assert.doesNotMatch(announcement.payload.speech, /request_id/u);
  assert.equal(announcement.payload.query, 'attempt.result.query 优先查询');
  assert.deepEqual(announcement.sourceRefs, [{ taskId: ref.taskId, attemptId: ref.attemptId }]);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(enqueueNativeFailureFallback(
    ledger,
    { taskId: ref.taskId, attemptId: ref.attemptId },
    '429 Too Many Requests request_id=x',
  ), null);
  assert.equal(ledger.outbox.listPending().length, 1);
});

test('S2-4 binding refined query is used when the attempt result has no refined query', (t) => {
  const { ledger, bus } = makeFixture(t);
  const ref = adoptTarget(bus, 's2-ledger-binding-query', { query: '原始多问合并查询' });
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: ref.targetId,
    childId: ref.targetId,
    delegated: true,
    refinedQuery: 'binding 精化查询',
  });
  // 直接写不含 result.query 的失败结果，确保命中 attempt.binding.refinedQuery 回退分支。
  const recorded = ledger.recordResult(
    ref.taskId,
    ref.attemptId,
    { attemptId: ref.attemptId, status: 'failed', summary: '429 Too Many Requests' },
    { enqueue: false },
  );
  assert.equal(recorded.outcome, 'recorded');
  assert.equal(attemptOf(ledger, ref).result?.query, undefined);
  const announcement = enqueueNativeFailureFallback(
    ledger,
    { taskId: ref.taskId, attemptId: ref.attemptId },
    '429 Too Many Requests',
  );
  assert.ok(announcement);
  assert.equal(announcement.payload.query, 'binding 精化查询');
});

test('S2-4 silent, non-failed, cancelled, superseded, and covered attempts cannot enqueue', (t) => {
  const { ledger, bus } = makeFixture(t);

  const silentRef = adoptTarget(bus, 's2-guard-silent', { silent: true });
  assert.equal(settleFailed(ledger, silentRef, '402 Insufficient Balance').kind, 'recorded');

  const completedRef = adoptTarget(bus, 's2-guard-completed');
  assert.equal(settleNativeCandidateToLedger(ledger, {
    targetId: completedRef.targetId,
    kind: 'continuable_subagent',
    status: 'completed',
  }).kind, 'recorded');

  const cancelledRef = adoptTarget(bus, 's2-guard-cancelled');
  assert.equal(ledger.requestCancel(cancelledRef.taskId, cancelledRef.attemptId, 'user_cancel'), true);
  ledger.confirmCancelled(cancelledRef.taskId, cancelledRef.attemptId);

  const supersededRef = adoptTarget(bus, 's2-guard-superseded');
  assert.equal(settleFailed(ledger, supersededRef, '429 Too Many Requests').kind, 'recorded');
  ledger.retry(supersededRef.taskId, 'user_retry');

  const coveredRef = adoptTarget(bus, 's2-guard-covered');
  assert.equal(settleFailed(ledger, coveredRef, '429 Too Many Requests').kind, 'recorded');
  ledger.outbox.enqueue({
    sourceRefs: [{ taskId: coveredRef.taskId, attemptId: coveredRef.attemptId }],
    payload: { speech: '已有终局公告。' },
  });
  assert.equal(ledger.outbox.listPending().length, 1);

  for (const ref of [silentRef, completedRef, cancelledRef, supersededRef, coveredRef]) {
    assert.equal(enqueueNativeFailureFallback(
      ledger,
      { taskId: ref.taskId, attemptId: ref.attemptId },
      '429 Too Many Requests',
    ), null);
  }
  assert.equal(ledger.outbox.listPending().length, 1);
});

test('S2-1/S2-3/S2-4 audit regressions: full 5xx text, nested cause rawDetail, null detail fallback, noisy Chinese filter', async (t) => {
  const err507 = classifyBackendError('HTTP 507 Insufficient Storage');
  assert.equal(err507.category, 'upstream_unavailable');
  assert.equal(classifyBackendError('failed at line 4020 req_500123').category, 'unknown');

  const chained = classifyBackendError(new Error('wrapper failure', {
    cause: new DshError('inner cause detail', { status: 402, remoteCode: 'insufficient_balance' }),
  }));
  assert.ok(chained.rawDetail.includes('wrapper failure'));
  assert.ok(chained.rawDetail.includes('inner cause detail'));

  const { ledger, clock, bus } = makeFixture(t);
  const noisyRef = adoptTarget(bus, 's2-noisy-zh');
  assert.equal(bus.settleNativeExecution({
    targetId: noisyRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '调用失败 HTTP 400 {"error":"bad"} status=400',
  }), true);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, BACKEND_FAILURE_SPEECH.unknown);

  const nullDetailRef = adoptTarget(bus, 's2-null-detail');
  assert.equal(settleFailed(ledger, nullDetailRef, 'HTTP 429 Too Many Requests').kind, 'recorded');
  const announcement = enqueueNativeFailureFallback(
    ledger,
    { taskId: nullDetailRef.taskId, attemptId: nullDetailRef.attemptId },
    null,
  );
  assert.ok(announcement);
  assert.equal(announcement.payload.speech, BACKEND_FAILURE_SPEECH.rate_limit);

  const authFailRef = adoptTarget(bus, 's2-zh-unauth');
  assert.equal(bus.settleNativeExecution({
    targetId: authFailRef.targetId,
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '调用失败 Unauthorized',
  }), true);
  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS * 2);
  const authAnnouncement = ledger.outbox.listPending()
    .find((item) => item.sourceRefs.some((r) => r.taskId === authFailRef.taskId));
  assert.equal(authAnnouncement?.payload.speech, BACKEND_FAILURE_SPEECH.unknown);

  const nullProtoFixture = makeFixture(t, {
    runner: {
      async execute() {
        throw Object.create(null);
      },
    },
  });
  const nullProtoHandle = nullProtoFixture.bus.dispatch({ query: QUERY, source: 'tool_call' });
  await drainBus();
  assert.equal(nullProtoFixture.ledger.get(nullProtoHandle.taskId)?.attempts[0]?.state, 'failed');
  assert.equal(
    nullProtoFixture.ledger.outbox.listPending()[0]?.payload.speech,
    BACKEND_FAILURE_SPEECH.unknown,
  );
});
