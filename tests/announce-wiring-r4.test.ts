import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AnnounceItem } from '../src/app/dialog.ts';
import type { BackgroundTaskLedger, PersistedAttempt } from '../src/background-task-ledger.ts';
import type { LiveSessionEvent, LiveSessionState } from '../src/pipelines/live-session-store.ts';
import { silentTts, type AgentProvider } from '../src/providers.ts';
import type { AssembledStreamingPipeline } from '../src/runtime/pipeline-assembly.ts';
import type { VoiceSessionOptions } from '../src/voice-session.ts';

type ReduceLiveSession = typeof import('../src/pipelines/live-session-store.ts')['reduceLiveSession'];
type MakeInitialLiveSessionState = typeof import('../src/pipelines/live-session-store.ts')['initialLiveSessionState'];
type CloseableLedger = BackgroundTaskLedger & { close(): void };
type VoiceAnnounceInput = Pick<AssembledStreamingPipeline,
  'speakAnnounce' | 'cancelAnnounce' | 'onFallbackAnnounceSpoken'
  | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'>;
type VoiceAnnounceOptions = Partial<Pick<VoiceSessionOptions,
  'speakAnnounce' | 'cancelAnnounce' | 'onFallbackAnnounceSpoken'
  | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'>>;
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
    deliveryId: `${TASK_ID}:a2`,
    toolCallId: 'call-a2',
    omniAssistantItemIds: ['omni-a2'],
    nowMs: 2800,
  });
  assert.equal(projected.state.tasks[TASK_ID]?.state, 'queued');
  assert.equal(projected.state.tasks[TASK_ID]?.attemptId, 'a2');
  assert.equal(projected.state.tasks[TASK_ID]?.deliveryId, `${TASK_ID}:a2`);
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
    'onFallbackAnnounceSpoken' | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'> = {
    onFallbackAnnounceSpoken: () => {},
    shouldSkipAnnounce: () => false,
    onAnnounceDropped: () => {},
    onAnnounceFailed: () => {},
  };
  for (const key of Object.keys(callbacks) as Array<keyof typeof callbacks>) {
    const callback = callbacks[key];
    assert.ok(callback);
    const input = { [key]: callback } as VoiceAnnounceInput;
    const options = voiceServerAnnounceOptions(input);
    assert.deepEqual(Object.keys(options), [key], `${key} must be forwarded independently`);
    assert.strictEqual(options[key], callback, `${key} must preserve the original callback reference`);
  }

  const omittedUndefined = voiceServerAnnounceOptions({
    speakAnnounce: undefined,
    cancelAnnounce,
    onFallbackAnnounceSpoken: undefined,
    shouldSkipAnnounce: undefined,
    onAnnounceDropped: undefined,
    onAnnounceFailed: undefined,
  });
  assert.deepEqual(Object.keys(omittedUndefined), []);
});

test('S28.4.2 Cascade announce options settle ledger deliveries spoken and interrupted', async () => {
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

  const ledgerModule = await import('../src/background-task-ledger.ts').catch((cause: unknown) => {
    throw new Error('background-task-ledger.ts must load before delivery settlement can be tested', { cause });
  });
  assert.equal(typeof ledgerModule.PersistentTaskLedger, 'function', 'PersistentTaskLedger runtime export');
  assert.equal(typeof ledgerModule.PersistentTaskLedger?.open, 'function', 'PersistentTaskLedger.open runtime export');

  const directory = mkdtempSync(join(tmpdir(), 'live-identity-wiring-r4-'));
  let ledger: CloseableLedger | undefined;
  let pipeline: AssembledStreamingPipeline | undefined;
  try {
    ledger = ledgerModule.PersistentTaskLedger.open({
      file: join(directory, 'tasks.jsonl'),
      processEpoch: 'live-identity-wiring-r4',
      log: () => {},
    });
    const env = { VOICE_PIPELINE: 'cascade', FAST_LANE: '0' };
    const plan = runtime.assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
    const dshAgent: AgentProvider = {
      name: 'fixture-dsh',
      async reply(text) { return { text, speech: text }; },
    };
    pipeline = runtime.assembleStreamingAgent({
      plan,
      env,
      dshAgent,
      tts: silentTts(16_000),
      activity: { last: 0, inflight: 0 },
      memory: () => '',
      taskStatus: () => '',
      audit: () => {},
      speculate: false,
      ledger: ledger as BackgroundTaskLedger,
      log: () => {},
    });

    assert.equal(pipeline.mode, 'cascade');
    assert.equal(pipeline.speakAnnounce, undefined, 'Cascade has no custom speakAnnounce callback');
    assert.equal(typeof pipeline.onFallbackAnnounceSpoken, 'function');

    const options = voiceServerAnnounceOptions(pipeline);
    assert.equal(options.speakAnnounce, undefined);
    assert.equal(options.cancelAnnounce, undefined);
    assert.strictEqual(options.onFallbackAnnounceSpoken, pipeline.onFallbackAnnounceSpoken);
    assert.deepEqual(Object.keys(options).sort(), [
      'onAnnounceDropped', 'onAnnounceFailed', 'onFallbackAnnounceSpoken', 'shouldSkipAnnounce',
    ]);

    const outcomes = [
      { taskId: 'spoken-task', attemptId: 'a-spoken', interrupted: false, expected: 'spoken' as const },
      { taskId: 'interrupted-task', attemptId: 'a-interrupted', interrupted: true, expected: 'interrupted' as const },
    ];
    for (const outcome of outcomes) {
      ledger.create({
        taskId: outcome.taskId,
        attemptId: outcome.attemptId,
        query: '测试 Cascade 播报结算出口',
        source: 'dsh_background',
        silent: false,
      });
      ledger.start(outcome.taskId, outcome.attemptId);
      const deliveryId = `${outcome.taskId}:${outcome.attemptId}`;
      assert.deepEqual(ledger.recordResult(outcome.taskId, outcome.attemptId, {
        attemptId: outcome.attemptId,
        status: 'completed',
        summary: outcome.taskId,
      }), { outcome: 'recorded', deliveryId });

      const item: AnnounceItem = {
        speech: outcome.taskId,
        taskId: outcome.taskId,
        attemptId: outcome.attemptId,
        deliveryId,
      };
      assert.equal(typeof options.onFallbackAnnounceSpoken, 'function');
      options.onFallbackAnnounceSpoken?.(item, outcome.interrupted);
      const persistedAttempt: PersistedAttempt | undefined = ledger.get(outcome.taskId)?.attempts
        .find((candidate) => candidate.attemptId === outcome.attemptId);
      assert.equal(persistedAttempt?.delivery?.state, outcome.expected);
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
// S28.4.1 → mapper 的空值、可选键耦合、独立回调引用与键缺省
// S28.4.2 → Cascade assembly 的 fallback 回调经 mapper 后结算 spoken/interrupted
// S28.4.3 → main 将 mapper 结果传入 runVoiceServer，回调不依赖 speakAnnounce
