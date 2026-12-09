import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AnnounceItem } from '../src/app/dialog.ts';
import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import type { BackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { silentTts, type AgentProvider } from '../src/providers.ts';
import {
  assemblePipelinePlan,
  assembleStreamingAgent,
  type AssembledStreamingPipeline,
  voiceServerAnnounceOptions,
} from '../src/runtime/pipeline-assembly.ts';
import type { VoiceSessionOptions } from '../src/voice-session.ts';

type CloseableLedger = BackgroundTaskLedgerV2;
type VoiceAnnounceInput = Partial<Pick<AssembledStreamingPipeline,
  'speakAnnounce' | 'cancelAnnounce' | 'onFallbackAnnounceSpoken'
  | 'shouldSkipAnnounce' | 'onAnnounceDropped' | 'onAnnounceFailed'
  | 'outbox' | 'onAnnounceOutcome'>>;

test('voiceServerAnnounceOptions omits absent keys and keeps independent callbacks', () => {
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

test('Cascade announce options settle ledger deliveries spoken and early-interrupted', async () => {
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
    const plan = assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
    const dshAgent: AgentProvider = {
      name: 'fixture-dsh',
      async reply(text) { return { text, speech: text }; },
    };
    const assembled = assembleStreamingAgent({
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

// 覆盖矩阵
// voiceServerAnnounceOptions → mapper 的空值、可选键耦合、独立回调引用与键缺省（含 outbox / onAnnounceOutcome）
// Cascade assembly 的 fallback 回调经 mapper 后写 Outbox：spoken→delivered，早段打断→pending 待补播
