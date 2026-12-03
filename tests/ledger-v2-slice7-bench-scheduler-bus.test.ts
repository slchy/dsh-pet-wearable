import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
} from '../src/announcement-outbox.ts';
import { ANNOUNCE_QUIET_MS, AnnounceScheduler } from '../src/app/announce-scheduler.ts';
import type { AnnounceItem, DialogRuntime } from '../src/app/dialog.ts';
import { resolveDeviceLink } from '../src/devices/index.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  BackgroundTaskBus,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import { DialogFsm } from '../src/dialog-fsm.ts';
import { TTS_CHARS_PER_SEC } from '../src/interrupted-tail.ts';
import { newActivityState } from '../src/keepalive.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAudioAnswer,
  AgentProvider,
  SttProvider,
  TtsProvider,
} from '../src/providers.ts';
import { assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import type { Connection } from '../src/transport.ts';
import { TurnRunner } from '../src/turn-runner.ts';
import { VoiceConnection } from '../src/voice/connection.ts';
import type { VoiceService } from '../src/voice/session-options.ts';

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
}

async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolvePromise: (value: T) => void = () => {};
  let rejectPromise: (error: unknown) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: (value: T) => { resolvePromise(value); },
    reject: (error: unknown) => { rejectPromise(error); },
  };
}

function stubAgent(): AgentProvider {
  return {
    name: 'stub-dsh',
    async reply() {
      return { text: 'ok', speech: 'ok', path: 'dsh' };
    },
    setAnnouncer() {},
    setTaskReporter() {},
  };
}

function stubTts(): TtsProvider {
  return {
    name: 'stub-tts',
    sampleRate: 24_000,
    async *synthesize() {
      yield Buffer.alloc(0);
    },
  };
}

function stubAudioAnswer(sampleRate = 24_000): AgentAudioAnswer {
  return {
    sampleRate,
    chunks: (async function* () {})(),
    transcript: () => '',
  };
}

function makeReadyLiveLane(speechAnswer: () => AgentAudioAnswer = () => stubAudioAnswer()) {
  return {
    willServe: () => true,
    canSpeakBackground: () => true,
    updateDynamicContext: () => true,
    speakFromText: () => speechAnswer(),
    cancelBackgroundSpeech: () => {},
    claim: () => null,
    discard: () => {},
  };
}

function createOutboxAnnouncement(
  outbox: AnnouncementOutbox,
  speech: string,
  maxEarlyRetries: number,
  taskId = 'task-s23',
): { readonly announceId: string; readonly item: AnnounceItem } {
  const entry = outbox.enqueue({
    sourceRefs: [{ taskId, attemptId: 'att-1' }],
    payload: { speech },
    maxEarlyRetries,
  });
  return {
    announceId: entry.announceId,
    item: {
      announceId: entry.announceId,
      sourceRefs: entry.sourceRefs,
      taskId,
      attemptId: 'att-1',
      speech,
    },
  };
}

function createScheduler(options: {
  readonly clock: VirtualClock;
  readonly outbox: AnnouncementOutbox;
  readonly foregroundPhase: () => string;
  readonly speakCanned: (text: string, emotion?: string) => Promise<void>;
  readonly onFallbackAnnounceSpoken?: (item: AnnounceItem, interrupted: boolean) => void;
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
}): AnnounceScheduler {
  return new AnnounceScheduler({
    clock: options.clock,
    presence: false,
    speakCanned: options.speakCanned,
    emitAnnounceText: () => {},
    foregroundPhase: options.foregroundPhase,
    onAnnounceOutcome: (item, outcome) => (
      item.announceId === undefined
        ? undefined
        : options.outbox.recordAttempt(item.announceId, outcome)
    ),
    ...(options.onFallbackAnnounceSpoken === undefined
      ? {}
      : { onFallbackAnnounceSpoken: options.onFallbackAnnounceSpoken }),
    ...(options.onAnnounceDropped === undefined
      ? {}
      : { onAnnounceDropped: options.onAnnounceDropped }),
    log: () => {},
  });
}

test('S22 background-report interruption grading uses media time for paraphrases', async (t) => {
  assert.equal(TTS_CHARS_PER_SEC, 4.8);

  const scenarios: ReadonlyArray<{
    readonly name: string;
    readonly speech: string;
    readonly playback: {
      readonly spokenBytes: number;
      readonly interrupted: boolean;
      readonly transcript: string;
      readonly spokenMs?: number;
      readonly totalMs?: number;
    };
    readonly expectedResult: 'defer' | 'spoken';
    readonly expectedStatus: 'pending' | 'partially_delivered';
    readonly expectedEarlyInterruptCount: number;
  }> = [
    {
      name: 'a long paraphrase after only 500 ms of PCM audio is early',
      speech: '四'.repeat(24),
      playback: {
        spokenBytes: 24_000,
        interrupted: true,
        transcript: '这是一段很长很长很长很长很长很长很长很长很长很长很长的口语转述',
      },
      expectedResult: 'defer',
      expectedStatus: 'pending',
      expectedEarlyInterruptCount: 1,
    },
    {
      name: 'a one-character paraphrase after 1500 ms of a 2000 ms audio clip is substantial',
      speech: '字'.repeat(60),
      playback: {
        spokenBytes: 144_000,
        interrupted: true,
        transcript: '好',
        spokenMs: 1_500,
        totalMs: 2_000,
      },
      expectedResult: 'spoken',
      expectedStatus: 'partially_delivered',
      expectedEarlyInterruptCount: 0,
    },
    {
      name: 'explicit short heard media time is early despite a large buffered byte count',
      speech: '短'.repeat(20),
      playback: {
        spokenBytes: 192_000,
        interrupted: true,
        transcript: '完整的四秒转述文本内容',
        spokenMs: 500,
        totalMs: 4_000,
      },
      expectedResult: 'defer',
      expectedStatus: 'pending',
      expectedEarlyInterruptCount: 1,
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const ledger = new InMemoryBackgroundTaskLedgerV2();
      const outbox = ledger.outbox;
      const orch = new LiveOrchestrator({ inner: stubAgent(), ledger, outbox, log: () => {} });
      orch.attachAudioLane(makeReadyLiveLane());
      try {
        const entry = outbox.enqueue({
          sourceRefs: [{ taskId: 'task-m1', attemptId: 'att-1' }],
          payload: { speech: scenario.speech },
          maxEarlyRetries: 2,
        });
        const result = await orch.speakBackgroundReport(
          {
            announceId: entry.announceId,
            sourceRefs: entry.sourceRefs,
            taskId: 'task-m1',
            attemptId: 'att-1',
            speech: scenario.speech,
          },
          async () => scenario.playback,
        );
        const stored = outbox.get(entry.announceId);
        assert.ok(stored !== undefined);
        assert.equal(result, scenario.expectedResult);
        assert.equal(stored.status, scenario.expectedStatus);
        assert.equal(stored.earlyInterruptCount, scenario.expectedEarlyInterruptCount);
      } finally {
        orch.dispose();
      }
    });
  }
});

test('S22 TurnRunner.speakAudioAnswer reports elapsed heard spokenMs and stream totalMs on cancellation', async (t) => {
  await t.test('post-stream playback-tail cancellation reports both spokenMs and totalMs', async () => {
    const clock = new VirtualClock();
    const pcm = Buffer.alloc(24_000 * 2 * 4);
    const runner = new TurnRunner({
      fsm: new DialogFsm(() => {}),
      agent: stubAgent(),
      tts: stubTts(),
      downlink: {
        sendAudio() {},
        sendControl() {},
        clearAudioQueue() {},
      },
      clock,
      playbackTailMs: 0,
      onTurnFinished: () => {},
      log: () => {},
    });

    const answer: AgentAudioAnswer = {
      sampleRate: 24_000,
      chunks: (async function* () {
        yield pcm;
      })(),
      transcript: () => 'Four seconds of speech.',
    };

    const playback = runner.speakAudioAnswer(answer);
    await clock.drain();
    await advance(clock, 600);
    runner.cancelCanned();
    await advance(clock, 150);

    const result = await playback;
    assert.equal(result.interrupted, true);
    assert.equal(result.totalMs, 4_000);
    assert.ok(
      typeof result.spokenMs === 'number' && result.spokenMs >= 500 && result.spokenMs <= 750,
      `expected spokenMs around 600ms, got ${String(result.spokenMs)}`,
    );
  });

  await t.test('mid-stream cancellation reports heard spokenMs and leaves totalMs undefined', async () => {
    const clock = new VirtualClock();
    const pcm = Buffer.alloc(24_000 * 2 * 2);
    const holdStream = deferred<void>();
    const runner = new TurnRunner({
      fsm: new DialogFsm(() => {}),
      agent: stubAgent(),
      tts: stubTts(),
      downlink: {
        sendAudio() {},
        sendControl() {},
        clearAudioQueue() {},
      },
      clock,
      playbackTailMs: 0,
      onTurnFinished: () => {},
      log: () => {},
    });

    const answer: AgentAudioAnswer = {
      sampleRate: 24_000,
      chunks: (async function* () {
        yield pcm;
        await holdStream.promise;
      })(),
      transcript: () => 'Mid-stream cancelled speech.',
    };

    const playback = runner.speakAudioAnswer(answer);
    await clock.drain();
    await advance(clock, 400);
    runner.cancelCanned();
    await clock.drain();

    const result = await playback;
    assert.equal(result.interrupted, true);
    assert.equal(result.totalMs, undefined);
    assert.ok(
      typeof result.spokenMs === 'number' && result.spokenMs >= 300 && result.spokenMs <= 500,
      `expected spokenMs around 400ms, got ${String(result.spokenMs)}`,
    );
    holdStream.resolve();
  });

  await t.test('normal uninterrupted playback reports spokenMs equal to totalMs', async () => {
    const clock = new VirtualClock();
    const pcm = Buffer.alloc(24_000 * 2 * 2);
    const runner = new TurnRunner({
      fsm: new DialogFsm(() => {}),
      agent: stubAgent(),
      tts: stubTts(),
      downlink: {
        sendAudio() {},
        sendControl() {},
        clearAudioQueue() {},
      },
      clock,
      playbackTailMs: 0,
      onTurnFinished: () => {},
      log: () => {},
    });

    const answer: AgentAudioAnswer = {
      sampleRate: 24_000,
      chunks: (async function* () {
        yield pcm;
      })(),
      transcript: () => 'Two seconds completed normally.',
    };

    const playback = runner.speakAudioAnswer(answer);
    await clock.drain();
    await advance(clock, 2_200);

    const result = await playback;
    assert.equal(result.interrupted, false);
    assert.equal(result.totalMs, 2_000);
    assert.equal(result.spokenMs, 2_000);
  });
});

test('S23 fallback announcements replay early interruption automatically in the same session', async (t) => {
  await t.test('early interrupt requeues until maxEarlyRetries is exhausted', async () => {
    const clock = new VirtualClock();
    const outbox = new InMemoryAnnouncementOutbox();
    const { announceId, item } = createOutboxAnnouncement(outbox, 'Background update', 1);
    const firstPlayback = deferred<void>();
    const secondPlayback = deferred<void>();
    const fallbackSpoken: Array<{ readonly item: AnnounceItem; readonly interrupted: boolean }> = [];
    let phase = 'listening';
    let speakCalls = 0;

    const scheduler = createScheduler({
      clock,
      outbox,
      foregroundPhase: () => phase,
      speakCanned: async () => {
        speakCalls += 1;
        if (speakCalls === 1) await firstPlayback.promise;
        else if (speakCalls === 2) await secondPlayback.promise;
      },
      onFallbackAnnounceSpoken: (spokenItem, interrupted) => {
        fallbackSpoken.push({ item: spokenItem, interrupted });
      },
    });

    try {
      scheduler.enqueue(item);
      await advance(clock, ANNOUNCE_QUIET_MS + 1);
      assert.equal(speakCalls, 1);

      phase = 'thinking';
      scheduler.noteUserSpeech(false);
      firstPlayback.resolve();
      await clock.drain();

      const afterFirst = outbox.get(announceId);
      assert.equal(afterFirst?.status, 'pending');
      assert.equal(afterFirst?.earlyInterruptCount, 1);
      assert.equal(scheduler.pendingCount, 1);
      assert.equal(fallbackSpoken.length, 0);

      phase = 'listening';
      await advance(clock, ANNOUNCE_QUIET_MS + 1);
      assert.equal(speakCalls, 2);

      phase = 'thinking';
      scheduler.noteUserSpeech(false);
      secondPlayback.resolve();
      await clock.drain();

      const afterSecond = outbox.get(announceId);
      assert.equal(afterSecond?.status, 'partially_delivered');
      assert.equal(afterSecond?.earlyInterruptCount, 2);
      assert.equal(scheduler.pendingCount, 0);
      assert.equal(fallbackSpoken.length, 1);
      assert.equal(fallbackSpoken[0]?.item, item);
      assert.equal(fallbackSpoken[0]?.interrupted, true);

      phase = 'listening';
      await advance(clock, ANNOUNCE_QUIET_MS * 3);
      assert.equal(speakCalls, 2);
    } finally {
      scheduler.dispose();
    }
  });

  await t.test('an uninterrupted automatic replay transitions the outbox entry to delivered', async () => {
    const clock = new VirtualClock();
    const outbox = new InMemoryAnnouncementOutbox();
    const { announceId, item } = createOutboxAnnouncement(outbox, 'Background update', 1);
    const firstPlayback = deferred<void>();
    let phase = 'listening';
    let speakCalls = 0;

    const scheduler = createScheduler({
      clock,
      outbox,
      foregroundPhase: () => phase,
      speakCanned: async () => {
        speakCalls += 1;
        if (speakCalls === 1) await firstPlayback.promise;
      },
    });

    try {
      scheduler.enqueue(item);
      await advance(clock, ANNOUNCE_QUIET_MS + 1);
      assert.equal(speakCalls, 1);

      phase = 'thinking';
      scheduler.noteUserSpeech(false);
      firstPlayback.resolve();
      await clock.drain();
      assert.equal(scheduler.pendingCount, 1);

      phase = 'listening';
      await advance(clock, ANNOUNCE_QUIET_MS + 1);

      assert.equal(speakCalls, 2);
      assert.equal(outbox.get(announceId)?.status, 'delivered');
      assert.equal(scheduler.pendingCount, 0);
    } finally {
      scheduler.dispose();
    }
  });

  await t.test('S23.1 assembleStreamingAgent forwards onAnnounceOutcome return value without double-counting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-v2-slice7-s23-assembly-'));
    const ledger = FileBackgroundTaskLedgerV2.open({ file: join(dir, 'background-tasks.jsonl') });
    const clock = new VirtualClock();
    const firstPlayback = deferred<void>();
    let phase = 'listening';
    let speakCalls = 0;

    const streaming = assembleStreamingAgent({
      plan: {
        mode: 'cascade',
        useCascadeFastLane: false,
        cascadeKey: '',
        useOmniProbeOnly: false,
        useOmniPlayback: false,
        explicit: true,
        notes: [],
      },
      env: {},
      dshAgent: stubAgent(),
      tts: stubTts(),
      activity: newActivityState(0),
      memory: () => '',
      taskStatus: () => '',
      audit: () => {},
      speculate: false,
      ledger,
      outbox: ledger.outbox,
      log: () => {},
    });

    const entry = ledger.outbox.enqueue({
      sourceRefs: [],
      payload: { speech: 'Cascade assembled update' },
      maxEarlyRetries: 1,
    });
    const item: AnnounceItem = {
      announceId: entry.announceId,
      sourceRefs: entry.sourceRefs,
      speech: entry.payload.speech,
    };

    const scheduler = new AnnounceScheduler({
      clock,
      presence: false,
      foregroundPhase: () => phase,
      speakCanned: async () => {
        speakCalls += 1;
        if (speakCalls === 1) await firstPlayback.promise;
      },
      emitAnnounceText: () => {},
      onAnnounceOutcome: streaming.onAnnounceOutcome,
      onFallbackAnnounceSpoken: streaming.onFallbackAnnounceSpoken,
      log: () => {},
    });

    try {
      scheduler.enqueue(item);
      await advance(clock, ANNOUNCE_QUIET_MS + 1);
      assert.equal(speakCalls, 1);

      phase = 'thinking';
      scheduler.noteUserSpeech(false);
      firstPlayback.resolve();
      await clock.drain();

      const afterFirst = ledger.outbox.get(entry.announceId);
      assert.equal(afterFirst?.status, 'pending');
      assert.equal(afterFirst?.earlyInterruptCount, 1);
      assert.equal(scheduler.pendingCount, 1);

      phase = 'listening';
      await advance(clock, ANNOUNCE_QUIET_MS + 1);
      assert.equal(speakCalls, 2);
      assert.equal(ledger.outbox.get(entry.announceId)?.status, 'delivered');
    } finally {
      scheduler.dispose();
      streaming.dispose();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('S23.1 VoiceConnection forwards PersistedAnnouncement from both host onAnnounceOutcome and outbox fallback', () => {
    const fakeConn = (): Connection => ({
      remote: 's23-voice-conn:1',
      isClosed: false,
      bind: () => {},
      sendAudio: () => {},
      sendControl: () => {},
      sendCall: () => {},
      sendWelcome: () => {},
      end: () => {},
    } as unknown as Connection);

    const fakeService = (): VoiceService => ({
      control: {
        port: 0,
        setHandlers: () => {},
        close: () => {},
      } as unknown as VoiceService['control'],
      activeSlot: { current: null },
    });

    const fakeStt: SttProvider = {
      name: 'fake-stt',
      open: () => ({
        feed: () => {},
        hangup: () => {},
        close: () => {},
      }),
    };

    const caps = {
      audioIn: 'pcm16' as const,
      capture: {},
      presence: false,
      power: false,
      summon: false,
      listenStart: false,
      played: false,
      ignorePhrases: [],
    };

    // Case 1: Host supplies onAnnounceOutcome (e.g. CascadeLedgerBridge) → wrapper returns PersistedAnnouncement.
    const outbox1 = new InMemoryAnnouncementOutbox();
    const ann1 = outbox1.enqueue({
      sourceRefs: [],
      payload: { speech: 'Host outcome forwarding' },
      maxEarlyRetries: 1,
    });
    const conn1 = new VoiceConnection(
      fakeConn(),
      {
        port: 0,
        host: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        agent: stubAgent(),
        stt: fakeStt,
        tts: stubTts(),
        gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
        playbackTailMs: 0,
        archiveDir: '',
        archiveMaxMb: 1,
        archiveKeep: 1,
        photoDir: '',
        controlPort: 0,
        photoTimeoutMs: 1_000,
        imageQuestion: '',
        pipelineMode: 'cascade',
        outbox: outbox1,
        onAnnounceOutcome: (item, outcome) => (
          item.announceId === undefined ? undefined : outbox1.recordAttempt(item.announceId, outcome)
        ),
      },
      resolveDeviceLink({ proto: 2, deviceId: 's23-conn-1', capabilities: caps }),
      fakeService(),
    );
    const dialog1 = (conn1 as unknown as { readonly dialog: DialogRuntime }).dialog;
    try {
      const announcer1 = (dialog1 as unknown as {
        readonly announcer: { readonly options: { readonly onAnnounceOutcome?: (item: AnnounceItem, outcome: { kind: 'interrupted'; progress: 'early' }) => { status: string } | void } };
      }).announcer;
      const returned1 = announcer1.options.onAnnounceOutcome?.(
        { announceId: ann1.announceId, speech: ann1.payload.speech },
        { kind: 'interrupted', progress: 'early' },
      );
      assert.equal(returned1?.status, 'pending');
      assert.equal(outbox1.get(ann1.announceId)?.earlyInterruptCount, 1);
    } finally {
      dialog1.dispose();
    }

    // Case 2: Host omits onAnnounceOutcome → VoiceConnection fallback records directly to outbox and returns PersistedAnnouncement.
    const outbox2 = new InMemoryAnnouncementOutbox();
    const ann2 = outbox2.enqueue({
      sourceRefs: [],
      payload: { speech: 'Fallback outbox forwarding' },
      maxEarlyRetries: 1,
    });
    const conn2 = new VoiceConnection(
      fakeConn(),
      {
        port: 0,
        host: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        agent: stubAgent(),
        stt: fakeStt,
        tts: stubTts(),
        gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
        playbackTailMs: 0,
        archiveDir: '',
        archiveMaxMb: 1,
        archiveKeep: 1,
        photoDir: '',
        controlPort: 0,
        photoTimeoutMs: 1_000,
        imageQuestion: '',
        pipelineMode: 'cascade',
        outbox: outbox2,
      },
      resolveDeviceLink({ proto: 2, deviceId: 's23-conn-2', capabilities: caps }),
      fakeService(),
    );
    const dialog2 = (conn2 as unknown as { readonly dialog: DialogRuntime }).dialog;
    try {
      const announcer2 = (dialog2 as unknown as {
        readonly announcer: { readonly options: { readonly onAnnounceOutcome?: (item: AnnounceItem, outcome: { kind: 'interrupted'; progress: 'early' }) => { status: string } | void } };
      }).announcer;
      const returned2 = announcer2.options.onAnnounceOutcome?.(
        { announceId: ann2.announceId, speech: ann2.payload.speech },
        { kind: 'interrupted', progress: 'early' },
      );
      assert.equal(returned2?.status, 'pending');
      assert.equal(outbox2.get(ann2.announceId)?.earlyInterruptCount, 1);
    } finally {
      dialog2.dispose();
    }
  });
});

test('S24 clear dismisses an active speakCanned announcement while dispose preserves pending', async (t) => {
  await t.test('clear dismisses the in-flight outbox entry so reconnect does not resurrect it', async () => {
    const clock = new VirtualClock();
    const outbox = new InMemoryAnnouncementOutbox();
    const { announceId, item } = createOutboxAnnouncement(outbox, 'Background update', 1);
    const playback = deferred<void>();
    const dropped: AnnounceItem[] = [];
    let speakCalls = 0;

    const scheduler = createScheduler({
      clock,
      outbox,
      foregroundPhase: () => 'listening',
      speakCanned: async () => {
        speakCalls += 1;
        await playback.promise;
      },
      onAnnounceDropped: (droppedItem) => { dropped.push(droppedItem); },
    });

    try {
      scheduler.enqueue(item);
      await advance(clock, ANNOUNCE_QUIET_MS + 1);
      assert.equal(speakCalls, 1);

      scheduler.clear();
      playback.resolve();
      await clock.drain();

      assert.equal(outbox.get(announceId)?.status, 'dismissed');
      assert.equal(outbox.listPending().length, 0);
      assert.equal(dropped.length, 1);
      assert.equal(dropped[0], item);
    } finally {
      scheduler.dispose();
    }
  });

  await t.test('dispose preserves the in-flight outbox entry as pending for reconnect', async () => {
    const clock = new VirtualClock();
    const outbox = new InMemoryAnnouncementOutbox();
    const { announceId, item } = createOutboxAnnouncement(outbox, 'Background update', 1);
    const playback = deferred<void>();
    const dropped: AnnounceItem[] = [];
    let speakCalls = 0;

    const scheduler = createScheduler({
      clock,
      outbox,
      foregroundPhase: () => 'listening',
      speakCanned: async () => {
        speakCalls += 1;
        await playback.promise;
      },
      onAnnounceDropped: (droppedItem) => { dropped.push(droppedItem); },
    });

    scheduler.enqueue(item);
    await advance(clock, ANNOUNCE_QUIET_MS + 1);
    assert.equal(speakCalls, 1);

    scheduler.dispose();
    playback.resolve();
    await clock.drain();

    assert.equal(outbox.get(announceId)?.status, 'pending');
    assert.equal(outbox.listPending().length, 1);
    assert.equal(dropped.length, 0);
  });
});

interface LedgerFailures {
  readonly markUnknown?: boolean;
  readonly bindHandoff?: boolean;
  readonly confirmCancelled?: boolean;
}

function createFaultLedger(
  ledger: BackgroundTaskLedgerV2,
  failures: LedgerFailures,
  onMarkUnknownCall: () => void,
): BackgroundTaskLedgerV2 {
  return new Proxy(ledger, {
    get(target, property) {
      if (property === 'markUnknown') {
        return (...args: Parameters<BackgroundTaskLedgerV2['markUnknown']>) => {
          onMarkUnknownCall();
          if (failures.markUnknown === true) {
            throw new Error('disk full');
          }
          return target.markUnknown(...args);
        };
      }
      if (property === 'bindHandoff' && failures.bindHandoff === true) {
        return () => {
          throw new Error('handoff bind failed');
        };
      }
      if (property === 'confirmCancelled' && failures.confirmCancelled === true) {
        return () => {
          throw new Error('cancellation confirmation failed');
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function createBusFixture(
  failures: LedgerFailures,
  runnerOverrides: Partial<BackgroundTaskRunner> = {},
): {
  readonly dir: string;
  readonly ledger: FileBackgroundTaskLedgerV2;
  readonly bus: BackgroundTaskBus;
  readonly events: BackgroundTaskLifecycleEvent[];
  readonly markUnknownCalls: () => number;
  cleanup(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-v2-slice7-m4-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(dir, 'background-tasks.jsonl'),
  });
  const events: BackgroundTaskLifecycleEvent[] = [];
  let markUnknownCount = 0;
  const wrappedLedger = createFaultLedger(ledger, failures, () => {
    markUnknownCount += 1;
  });
  const runner: BackgroundTaskRunner = {
    execute: runnerOverrides.execute ?? (async () => ({
      text: 'complete',
      speech: 'complete',
      asyncDispatched: false,
    })),
    ...(runnerOverrides.cancelRunning === undefined
      ? {}
      : { cancelRunning: runnerOverrides.cancelRunning }),
  };
  const bus = new BackgroundTaskBus({
    ledger: wrappedLedger,
    runner,
    onReport: () => {},
    onLifecycle: (event) => { events.push(event); },
    log: () => {},
  });
  return {
    dir,
    ledger,
    bus,
    events,
    markUnknownCalls: () => markUnknownCount,
    cleanup() {
      bus.dispose();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertNoUnknownProjection(
  handle: { state(): string },
  events: readonly BackgroundTaskLifecycleEvent[],
  markUnknownCalls: number,
): void {
  assert.equal(markUnknownCalls, 1, 'ledger.markUnknown must actually be attempted once');
  assert.notEqual(handle.state(), 'unknown');
  assert.equal(events.filter((event) => event.type === 'unknown').length, 0);
}

test('S25 a throwing ledger.markUnknown never advances local memory projection to unknown', async (t) => {
  await t.test('site 1: adoptDispatched with missing asyncTargetId', () => {
    const fixture = createBusFixture({ markUnknown: true });
    try {
      const handle = fixture.bus.adoptDispatched(
        { source: 'tool_call', query: 'missing target', silent: false },
        { asyncTargetId: '', asyncKind: 'job' },
      );
      assertNoUnknownProjection(handle, fixture.events, fixture.markUnknownCalls());
    } finally {
      fixture.cleanup();
    }
  });

  await t.test('site 2: adoptDispatched when bindHandoff and markUnknown throw', () => {
    const fixture = createBusFixture({ markUnknown: true, bindHandoff: true });
    try {
      const handle = fixture.bus.adoptDispatched(
        { source: 'tool_call', query: 'bind fail', silent: false },
        { asyncTargetId: 'job-bind-fail', asyncKind: 'job' },
      );
      assertNoUnknownProjection(handle, fixture.events, fixture.markUnknownCalls());
    } finally {
      fixture.cleanup();
    }
  });

  await t.test('site 3: worker async handoff with missing asyncTargetId', async () => {
    const fixture = createBusFixture(
      { markUnknown: true },
      {
        execute: async () => ({
          text: '[ASYNC]',
          speech: '',
          asyncDispatched: true,
          asyncTargetId: '',
          asyncKind: 'job',
        }),
      },
    );
    try {
      const handle = fixture.bus.dispatch({
        source: 'tool_call',
        query: 'worker missing target',
        silent: false,
      });
      await flushMicrotasks();
      assertNoUnknownProjection(handle, fixture.events, fixture.markUnknownCalls());
    } finally {
      fixture.cleanup();
    }
  });

  await t.test('site 4: finishCancelled on host AbortError when confirmCancelled and markUnknown throw', async () => {
    const execution = deferred<{ readonly text: string }>();
    const fixture = createBusFixture(
      { markUnknown: true, confirmCancelled: true },
      { execute: () => execution.promise },
    );
    try {
      const handle = fixture.bus.dispatch({
        source: 'tool_call',
        query: 'host aborted',
        silent: false,
      });
      await flushMicrotasks();
      const abortErr = new Error('aborted by host');
      abortErr.name = 'AbortError';
      execution.reject(abortErr);
      await flushMicrotasks();
      assertNoUnknownProjection(handle, fixture.events, fixture.markUnknownCalls());
    } finally {
      fixture.cleanup();
    }
  });

  await t.test('site 5: cancelAll on a live task when confirmCancelled and markUnknown throw', async () => {
    const execution = deferred<{ readonly text: string }>();
    const fixture = createBusFixture(
      { markUnknown: true, confirmCancelled: true },
      { execute: () => execution.promise },
    );
    try {
      const handle = fixture.bus.dispatch({
        source: 'tool_call',
        query: 'cancelAll live',
        silent: false,
      });
      await flushMicrotasks();
      fixture.bus.cancelAll('user_cancel');
      await flushMicrotasks();
      assertNoUnknownProjection(handle, fixture.events, fixture.markUnknownCalls());
      execution.resolve({ text: 'late' });
      await flushMicrotasks();
    } finally {
      fixture.cleanup();
    }
  });

  await t.test('site 6: cancelAll on a handed-off task when confirmCancelled and markUnknown throw', async () => {
    let hostCancelCalls = 0;
    const fixture = createBusFixture(
      { markUnknown: true, confirmCancelled: true },
      {
        cancelRunning: () => {
          hostCancelCalls += 1;
        },
      },
    );
    try {
      const handle = fixture.bus.adoptDispatched(
        { source: 'tool_call', query: 'cancelAll handed', silent: false },
        { asyncTargetId: 'job-handed-1', asyncKind: 'job' },
      );
      fixture.bus.cancelAll('user_cancel');
      await flushMicrotasks();
      assert.equal(hostCancelCalls, 1);
      assertNoUnknownProjection(handle, fixture.events, fixture.markUnknownCalls());
    } finally {
      fixture.cleanup();
    }
  });

  await t.test('control: successful markUnknown advances projection to unknown and emits lifecycle event', () => {
    const fixture = createBusFixture({});
    try {
      const handle = fixture.bus.adoptDispatched(
        { source: 'tool_call', query: 'control unknown', silent: false },
        { asyncTargetId: '', asyncKind: 'job' },
      );
      assert.equal(fixture.markUnknownCalls(), 1);
      assert.equal(handle.state(), 'unknown');
      assert.equal(fixture.events.filter((event) => event.type === 'unknown').length, 1);
    } finally {
      fixture.cleanup();
    }
  });
});
