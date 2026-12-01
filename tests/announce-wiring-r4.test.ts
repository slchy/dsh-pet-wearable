import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AnnounceItem } from '../src/app/dialog.ts';
import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import type { BackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type { LiveSessionEvent, LiveSessionState } from '../src/pipelines/live-session-store.ts';
import { silentTts, type AgentProvider } from '../src/providers.ts';
import type { AssembledStreamingPipeline } from '../src/runtime/pipeline-assembly.ts';
import type { VoiceSessionOptions } from '../src/voice-session.ts';

type ReduceLiveSession = typeof import('../src/pipelines/live-session-store.ts')['reduceLiveSession'];
type MakeInitialLiveSessionState = typeof import('../src/pipelines/live-session-store.ts')['initialLiveSessionState'];
type CloseableLedger = BackgroundTaskLedgerV2;
type VoiceAnnounceInput = Partial<Pick<AssembledStreamingPipeline,
  'speakAnnounce' | 'cancelAnnounce' | 'onFallbackAnnounceSpoken'
  | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'
  | 'outbox' | 'onAnnounceOutcome'>>;
type VoiceAnnounceOptions = Partial<Pick<VoiceSessionOptions,
  'speakAnnounce' | 'cancelAnnounce' | 'onFallbackAnnounceSpoken'
  | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'
  | 'outbox' | 'onAnnounceOutcome'>>;
type VoiceAnnounceMapper = (
  streaming: VoiceAnnounceInput | null | undefined,
) => VoiceAnnounceOptions;

const TASK_ID = 'r4-live-task';

async function loadLiveSessionStore() {
  try {
    return await import('../src/pipelines/live-session-store.ts');
  } catch (cause) {
    throw new Error('live-session-store.ts must load before its behavior can be tested', { cause });
  }
}

async function loadPipelineAssembly() {
  try {
    return await import('../src/runtime/pipeline-assembly.ts');
  } catch (cause) {
    throw new Error('pipeline-assembly.ts must load before its behavior can be tested', { cause });
  }
}

function queuedProjection(
  initialLiveSessionState: MakeInitialLiveSessionState,
  reduce: ReduceLiveSession,
): LiveSessionState {
  const initial = initialLiveSessionState();
  const projected = reduce(initial, {
    type: 'turn.delegated',
    turnNo: 28,
    rawAsr: '请执行后台任务',
    query: '检查当前投影身份',
    taskId: TASK_ID,
    attemptId: 'a2',
    toolCallId: 'call-a2',
    omniAssistantItemIds: ['omni-a2'],
    nowMs: 2800,
  });
  assert.equal(projected.state.tasks[TASK_ID]?.state, 'queued');
  assert.equal(projected.state.tasks[TASK_ID]?.attemptId, 'a2');
  return projected.state;
}

function assertOldIdentityIsIgnored(
  reduce: ReduceLiveSession,
  state: LiveSessionState,
  event: LiveSessionEvent,
): void {
  const priorTaskOrder = state.taskOrder;
  const priorTurns = state.turns;
  const priorTasks = state.tasks;
  const priorSeq = state.seq;
  const next = reduce(state, event);

  assert.strictEqual(next.state, state, 'mismatched identity must leave the state untouched');
  assert.strictEqual(next.state.tasks, priorTasks);
  assert.strictEqual(next.state.turns, priorTurns);
  assert.strictEqual(next.state.taskOrder, priorTaskOrder);
  assert.equal(next.state.seq, priorSeq);
  assert.deepEqual(next.effects, [], 'mismatched identity must not emit effects');
}

// Main（2026-12-01，规格 S28.7.4）：S28.3（G4）无具体复现，不实施；作者原稿中的 S28.3.1/S28.3.2 两条测试已由 Main 在锁定前删除，其余未改。原稿：repair-logs/r4/codex/live-identity-wiring-r4.original.test.ts

test('S28.4.1 voiceServerAnnounceOptions omits absent keys and keeps independent callbacks', async () => {
  const module = await loadPipelineAssembly();
  const runtime = module as unknown as { readonly voiceServerAnnounceOptions?: unknown };
  assert.equal(typeof runtime?.voiceServerAnnounceOptions, 'function', 'voiceServerAnnounceOptions runtime export');
  const voiceServerAnnounceOptions = runtime.voiceServerAnnounceOptions as VoiceAnnounceMapper;

  assert.deepEqual(voiceServerAnnounceOptions(null), {});
  assert.deepEqual(voiceServerAnnounceOptions(undefined), {});

  const speakAnnounce: NonNullable<VoiceSessionOptions['speakAnnounce']> = async () => 'defer';
  const cancelAnnounce: NonNullable<VoiceSessionOptions['cancelAnnounce']> = () => {};
  assert.deepEqual(
    Object.keys(voiceServerAnnounceOptions({ speakAnnounce, cancelAnnounce })).sort(),
    ['cancelAnnounce', 'speakAnnounce'],
  );
  assert.deepEqual(
    Object.keys(voiceServerAnnounceOptions({ cancelAnnounce })).sort(),
    [],
    'cancelAnnounce is omitted when there is no speakAnnounce capability',
  );
  assert.deepEqual(
    Object.keys(voiceServerAnnounceOptions({ speakAnnounce })).sort(),
    ['speakAnnounce'],
  );

  const callbacks: Pick<VoiceSessionOptions,
    'onFallbackAnnounceSpoken' | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'
    | 'onAnnounceOutcome'> = {
    onFallbackAnnounceSpoken: () => {},
    shouldSkipAnnounce: () => false,
    onAnnounceDropped: () => {},
    onAnnounceFailed: () => {},
    onAnnounceOutcome: () => {},
  };
  for (const key of Object.keys(callbacks) as Array<keyof typeof callbacks>) {
    const callback = callbacks[key];
    assert.ok(callback);
    const input = { [key]: callback } as VoiceAnnounceInput;
    const options = voiceServerAnnounceOptions(input);
    assert.deepEqual(Object.keys(options), [key], `${key} must be forwarded independently`);
    assert.strictEqual(options[key], callback, `${key} must preserve the original callback reference`);
  }

  // Slice 2：Outbox 与 settle 出口一样属于独立能力，不能挂在 speakAnnounce 条件下。
  const outbox = new InMemoryAnnouncementOutbox();
  const outboxOptions = voiceServerAnnounceOptions({ outbox });
  assert.deepEqual(Object.keys(outboxOptions), ['outbox']);
  assert.strictEqual(outboxOptions.outbox, outbox, 'outbox must preserve the shared reference');

  const omittedUndefined = voiceServerAnnounceOptions({
    speakAnnounce: undefined,
    cancelAnnounce,
    onFallbackAnnounceSpoken: undefined,
    shouldSkipAnnounce: undefined,
    onAnnounceDropped: undefined,
    onAnnounceFailed: undefined,
    outbox: undefined,
    onAnnounceOutcome: undefined,
  });
  assert.deepEqual(Object.keys(omittedUndefined), []);
});

test('S28.4.2 Cascade announce options settle ledger deliveries spoken and early-interrupted', async () => {
  const module = await loadPipelineAssembly();
  const runtime = module as unknown as {
    readonly voiceServerAnnounceOptions?: unknown;
    readonly assemblePipelinePlan: typeof import('../src/runtime/pipeline-assembly.ts')['assemblePipelinePlan'];
    readonly assembleStreamingAgent: typeof import('../src/runtime/pipeline-assembly.ts')['assembleStreamingAgent'];
  };
  assert.equal(typeof runtime?.voiceServerAnnounceOptions, 'function', 'voiceServerAnnounceOptions runtime export');
  assert.equal(typeof runtime?.assemblePipelinePlan, 'function', 'assemblePipelinePlan runtime export');
  assert.equal(typeof runtime?.assembleStreamingAgent, 'function', 'assembleStreamingAgent runtime export');
  const voiceServerAnnounceOptions = runtime.voiceServerAnnounceOptions as VoiceAnnounceMapper;

  const ledgerModule = await import('../src/background-task-ledger-v2.ts').catch((cause: unknown) => {
    throw new Error('background-task-ledger-v2.ts must load before announcement settlement can be tested', { cause });
  });
  assert.equal(typeof ledgerModule.FileBackgroundTaskLedgerV2, 'function', 'FileBackgroundTaskLedgerV2 runtime export');
  assert.equal(typeof ledgerModule.FileBackgroundTaskLedgerV2?.open, 'function', 'FileBackgroundTaskLedgerV2.open runtime export');

  const directory = mkdtempSync(join(tmpdir(), 'live-identity-wiring-r4-'));
  let ledger: CloseableLedger | undefined;
  let pipeline: AssembledStreamingPipeline | undefined;
  try {
    const openedLedger = ledgerModule.FileBackgroundTaskLedgerV2.open({
      file: join(directory, 'tasks.jsonl'),
      processEpoch: 'live-identity-wiring-r4',
      log: () => {},
    });
    ledger = openedLedger;
    const env = { VOICE_PIPELINE: 'cascade', FAST_LANE: '0' };
    const plan = runtime.assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
    const dshAgent: AgentProvider = {
      name: 'fixture-dsh',
      async reply(text) { return { text, speech: text }; },
    };
    const assembled = runtime.assembleStreamingAgent({
      plan,
      env,
      dshAgent,
      tts: silentTts(16_000),
      activity: { last: 0, inflight: 0 },
      memory: () => '',
      taskStatus: () => '',
      audit: () => {},
      speculate: false,
      ledger: openedLedger,
      log: () => {},
    });
    pipeline = assembled;

    assert.equal(assembled.mode, 'cascade');
    assert.equal(assembled.speakAnnounce, undefined, 'Cascade has no custom speakAnnounce callback');
    assert.equal(typeof assembled.onFallbackAnnounceSpoken, 'function');
    assert.strictEqual(assembled.outbox, openedLedger.outbox, 'assembly must reuse the ledger Outbox');

    const options = voiceServerAnnounceOptions(assembled);
    assert.equal(options.speakAnnounce, undefined);
    assert.equal(options.cancelAnnounce, undefined);
    assert.strictEqual(options.onFallbackAnnounceSpoken, assembled.onFallbackAnnounceSpoken);
    assert.strictEqual(options.outbox, openedLedger.outbox);
    assert.equal(typeof options.onAnnounceOutcome, 'function');
    assert.deepEqual(Object.keys(options).sort(), [
      'onAnnounceDropped', 'onAnnounceFailed', 'onAnnounceOutcome',
      'onFallbackAnnounceSpoken', 'outbox', 'shouldSkipAnnounce',
    ]);

    const outcomes = [
      {
        taskId: 'spoken-task',
        attemptId: 'a-spoken',
        interrupted: false,
        expectedStatus: 'delivered' as const,
        expectedKind: 'spoken' as const,
      },
      {
        taskId: 'interrupted-task',
        attemptId: 'a-interrupted',
        interrupted: true,
        expectedStatus: 'pending' as const,
        expectedKind: 'interrupted' as const,
      },
    ];
    for (const outcome of outcomes) {
      openedLedger.create({
        taskId: outcome.taskId,
        attemptId: outcome.attemptId,
        query: '测试 Cascade 播报结算出口',
        source: 'dsh_background',
        silent: false,
      });
      openedLedger.start(outcome.taskId, outcome.attemptId);
      const recorded = openedLedger.recordResult(outcome.taskId, outcome.attemptId, {
        attemptId: outcome.attemptId,
        status: 'completed',
        summary: outcome.taskId,
      });
      if (recorded.outcome !== 'recorded' || recorded.announcement === undefined) {
        assert.fail('recordResult must atomically enqueue an announcement');
      }
      const announcement = recorded.announcement;
      assert.equal(announcement.status, 'pending');
      assert.deepEqual(announcement.sourceRefs, [{
        taskId: outcome.taskId,
        attemptId: outcome.attemptId,
      }]);

      const item: AnnounceItem = {
        speech: outcome.taskId,
        taskId: outcome.taskId,
        attemptId: outcome.attemptId,
        announceId: announcement.announceId,
        sourceRefs: announcement.sourceRefs,
      };
      assert.equal(typeof options.onFallbackAnnounceSpoken, 'function');
      options.onFallbackAnnounceSpoken?.(item, outcome.interrupted);

      const persisted = openedLedger.outbox.get(announcement.announceId);
      assert.equal(persisted?.status, outcome.expectedStatus);
      assert.equal(persisted?.attempts.length, 1, '同一出口只追加一次投递尝试');
      const settledKind = persisted?.attempts[0]?.outcome.kind;
      assert.equal(settledKind, outcome.expectedKind);
      if (outcome.interrupted) {
        assert.equal(
          persisted?.earlyInterruptCount,
          1,
          '早段打断保持 pending，等待下个安静窗自动重播',
        );
        const settledOutcome = persisted?.attempts[0]?.outcome;
        if (settledOutcome?.kind === 'interrupted') {
          assert.equal(settledOutcome.progress, 'early');
        }
      }
    }
  } finally {
    pipeline?.dispose();
    ledger?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('S28.4.3 main passes announce options from streaming to runVoiceServer', () => {
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.equal(/\.\.\.voiceServerAnnounceOptions\(streaming\)/u.test(mainSource), true,
    'runVoiceServer must receive the mapper output');
  assert.equal(/\.\.\.\(streaming\?\.speakAnnounce\s*===\s*undefined[\s\S]{0,240}?onFallbackAnnounceSpoken\s*:/u.test(mainSource), false,
    'fallback settlement must not be gated by speakAnnounce');
});

// 覆盖矩阵
// S28.4.1 → mapper 的空值、可选键耦合、独立回调引用与键缺省（含 outbox / onAnnounceOutcome）
// S28.4.2 → Cascade assembly 的 fallback 回调经 mapper 后写 Outbox：spoken→delivered，早段打断→pending 待补播
// S28.4.3 → main 将 mapper 结果传入 runVoiceServer，回调不依赖 speakAnnounce
