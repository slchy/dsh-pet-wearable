/** 永久契约：ASR 因果定稿、轮间播报调度、在途公告续播与本机 MCP 白名单。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { asCommitSeq } from '../src/causal.ts';
import type { CoreEffect } from '../src/session-core.ts';
import { ANNOUNCE_QUIET_MS, AnnounceScheduler, type AnnounceItem } from '../src/app/announce-scheduler.ts';
import { DialogRuntime, type DialogOptions } from '../src/app/dialog.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import type { FastVoiceEngine, EngineEvent } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { AgentAudioAnswer, TtsProvider } from '../src/providers.ts';
import { AsrFront, type AsrFrontPorts } from '../src/voice/asr-front.ts';

const guard = await import(new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href) as {
  readonly DEFAULT_ALLOWED_MCP_SERVERS: readonly string[];
  readonly collectExternalMcpTools: (schemas: unknown, config?: unknown) => {
    readonly toolNames: string[];
    readonly serverNames: string[];
  };
  readonly evaluateMainAgentMcpGuard: (execution: unknown, config?: unknown) => string | undefined;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeAsrFront(overrides: Partial<AsrFrontPorts> = {}) {
  let now = 1_000;
  let lastVoicedAt = 1_000;
  let speaking = false;
  let dropPreTurn = false;
  const dispatched: Array<{ readonly type: string; readonly text: string }> = [];
  const finals: string[] = [];
  const logs: string[] = [];
  const front = new AsrFront({
    now: () => now,
    lastVoicedAtMs: () => lastVoicedAt,
    isSpeaking: () => speaking,
    generation: () => 1,
    dispatch: (event) => {
      dispatched.push({ type: event.type, text: 'text' in event ? event.text : '' });
      if (dropPreTurn && event.type === 'sentence') {
        return [{ type: 'drop', why: 'pre-turn' } satisfies CoreEffect];
      }
      return [];
    },
    notePartial: () => {},
    userPartial: () => {},
    emitAsr: (text, final) => { if (final) finals.push(text); },
    archive: () => {},
    decodeSettled: () => {},
    log: (line) => logs.push(line),
    ...overrides,
  });
  return {
    front,
    dispatched,
    finals,
    logs,
    setNow(value: number) { now = value; },
    setLastVoicedAt(value: number) { lastVoicedAt = value; },
    setSpeaking(value: boolean) { speaking = value; },
    setDropPreTurn(value: boolean) { dropPreTurn = value; },
  };
}

test('S1.1–S1.3 新 commit 序号沿用封段有声水位，不把续说 B 判成静音', () => {
  const rig = makeAsrFront();
  rig.setNow(1_200);
  rig.setLastVoicedAt(1_000);
  rig.front.noteCommit(asCommitSeq(1));

  rig.setLastVoicedAt(1_400);
  rig.setNow(1_460);
  rig.front.onSentence('A', 1, asCommitSeq(1));

  rig.setNow(1_470);
  rig.setSpeaking(true);
  rig.front.onPartial('B', asCommitSeq(2));
  rig.setNow(1_720);
  rig.front.onSentence('B', 2, asCommitSeq(2));

  assert.deepEqual(rig.finals, ['A', 'B']);
  assert.deepEqual(rig.dispatched, [
    { type: 'sentence', text: 'A' },
    { type: 'partial', text: 'B' },
    { type: 'sentence', text: 'B' },
  ]);

  rig.setNow(1_740);
  rig.front.onSentence('B 重复定稿', 3, asCommitSeq(2));
  rig.front.onPartial('Thank', asCommitSeq(2));
  assert.deepEqual(rig.finals, ['A', 'B']);
  assert.equal(rig.dispatched.length, 3, '同封段重复定稿与 speaking 幻觉 partial 均被声学闸拦截');
});

test('S1.3/S1.4 commit 1 解码期间的晚到有声帧不放行旧号幻觉，但放行 commit 2 续说', () => {
  const rig = makeAsrFront();
  rig.setNow(1_000);
  rig.setLastVoicedAt(1_000);
  rig.front.noteCommit(asCommitSeq(1));

  rig.setLastVoicedAt(1_400);
  rig.setNow(1_460);
  rig.front.onSentence('第一句', 1, asCommitSeq(1));
  rig.setSpeaking(true);

  rig.front.onSentence('旧号重复定稿', 2, asCommitSeq(1));
  rig.front.onPartial('同号幻觉', asCommitSeq(1));
  rig.front.onPartial('无号幻觉');
  rig.front.onPartial('续说片段', asCommitSeq(2));
  rig.front.onSentence('续说定稿', 3, asCommitSeq(2));

  assert.deepEqual(rig.finals, ['第一句', '续说定稿']);
  assert.deepEqual(rig.dispatched, [
    { type: 'sentence', text: '第一句' },
    { type: 'partial', text: '续说片段' },
    { type: 'sentence', text: '续说定稿' },
  ]);
});

test('S1.2 延迟 noteCommit 时，单调递增的 commitSeq 仍让独立新封段通过', () => {
  const rig = makeAsrFront();
  rig.setLastVoicedAt(1_400);
  rig.setNow(1_460);
  rig.front.onSentence('A', 1, asCommitSeq(1));
  rig.setNow(1_720);
  rig.front.onSentence('B', 2, asCommitSeq(2));

  assert.deepEqual(rig.finals, ['A', 'B']);
  assert.deepEqual(rig.dispatched, [
    { type: 'sentence', text: 'A' },
    { type: 'sentence', text: 'B' },
  ]);
});

test('S1.3 无 commitSeq 的重复定稿与 speaking 幻觉 partial 仍由有声水位拦截', () => {
  const rig = makeAsrFront();
  rig.front.onSentence('原句', 1);
  rig.setNow(1_100);
  rig.front.onSentence('重复定稿', 2);
  rig.setSpeaking(true);
  rig.front.onPartial('Thank');

  assert.deepEqual(rig.finals, ['原句']);
  assert.deepEqual(rig.dispatched, [{ type: 'sentence', text: '原句' }]);
});

test('S1.4 时钟量级不匹配仍只记录一次告警', () => {
  const rig = makeAsrFront({
    now: () => 20_000,
    lastVoicedAtMs: () => 1.7e12,
  });
  rig.front.onSentence('句子', 1);
  rig.setSpeaking(true);
  rig.front.onPartial('Thank');
  rig.front.onPartial('Okay');

  assert.equal(rig.logs.filter((line) => line.includes('两把时钟不同源')).length, 1);
});

test('S1.1 commit 封段水位表最多保留 32 个序号', () => {
  const rig = makeAsrFront();
  for (let seq = 1; seq <= 33; seq += 1) {
    rig.setNow(seq * 100);
    rig.setLastVoicedAt(seq * 100);
    rig.front.noteCommit(asCommitSeq(seq));
  }

  rig.setNow(5_000);
  rig.setLastVoicedAt(4_200);
  rig.front.onSentence('被淘汰的旧 commit', 1, asCommitSeq(1));
  rig.setSpeaking(true);
  rig.front.onPartial('旧段尾部重解码', asCommitSeq(1));

  assert.deepEqual(rig.finals, ['被淘汰的旧 commit']);
  assert.equal(rig.dispatched.filter((event) => event.type === 'partial').length, 0);
});

test('S1.4 pre-turn drop 不推进 commit 与定稿水位', () => {
  const seqRig = makeAsrFront();
  seqRig.front.onSentence('已接受', 1, asCommitSeq(1));
  seqRig.setDropPreTurn(true);
  seqRig.setNow(1_100);
  seqRig.front.onSentence('开轮前迟到句', 2, asCommitSeq(9));
  assert.deepEqual(seqRig.dispatched, [
    { type: 'sentence', text: '已接受' },
    { type: 'sentence', text: '开轮前迟到句' },
  ], '因果判据放行新序号后，内核仍负责识别 pre-turn');
  seqRig.setDropPreTurn(false);
  seqRig.setNow(1_200);
  seqRig.front.onSentence('后续真实句', 3, asCommitSeq(2));
  assert.deepEqual(seqRig.finals, ['已接受', '后续真实句']);

  const timeRig = makeAsrFront();
  timeRig.front.onSentence('已接受', 1, asCommitSeq(1));
  timeRig.setDropPreTurn(true);
  timeRig.setLastVoicedAt(1_050);
  timeRig.setNow(1_100);
  timeRig.front.onSentence('开轮前迟到句', 2, asCommitSeq(9));
  timeRig.setDropPreTurn(false);
  timeRig.setNow(1_200);
  timeRig.setLastVoicedAt(1_050);
  timeRig.setSpeaking(true);
  timeRig.front.onPartial('真实续说', asCommitSeq(2));
  assert.deepEqual(timeRig.dispatched, [
    { type: 'sentence', text: '已接受' },
    { type: 'sentence', text: '开轮前迟到句' },
    { type: 'partial', text: '真实续说' },
  ], 'pre-turn 定稿的时间戳不能遮住之后的有声帧');
});

const DIALOG_CAPABILITIES: DeviceCapabilities = {
  audioIn: 'pcm16', capture: {}, presence: false, power: false, summon: false,
  listenStart: false, played: false, ignorePhrases: [],
};

const DIALOG_TTS: TtsProvider = {
  name: 'f1-tts',
  sampleRate: 24_000,
  async *synthesize() { assert.fail('Live 合约测试不应调用外部 TTS'); },
};

function makeDialog(t: TestContext, clock: VirtualClock, overrides: Partial<DialogOptions> = {}) {
  const dialog = new DialogRuntime({
    clock,
    caps: DIALOG_CAPABILITIES,
    agent: { name: 'f1-agent', async reply() { return { text: '', speech: '' }; } },
    tts: DIALOG_TTS,
    downlink: { sendAudio: () => {}, sendControl: () => {} },
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    allowTtsFallback: false,
    env: { call: () => true, assemble: () => {}, end: () => {} },
    log: () => {},
    ...overrides,
  });
  t.after(() => dialog.dispose());
  return dialog;
}

function controlledEngine(respond: (text: string) => AsyncGenerator<EngineEvent>): FastVoiceEngine {
  return {
    mode: 'live',
    isHealthy: () => true,
    abortSpeculation: () => {},
    respond: async function* (turn) {
      yield* respond(turn.text);
    },
  };
}

test('S2.1 队列已有下一轮时，第一轮收尾不让无麦克风播报插到下一轮前', async (t) => {
  const clock = new VirtualClock();
  const firstGate = deferred<void>();
  const secondGate = deferred<void>();
  const firstStarted = deferred<void>();
  const secondStarted = deferred<void>();
  const events: string[] = [];
  const engine = controlledEngine(async function* (text) {
    if (text === '第一轮') {
      firstStarted.resolve(undefined);
      await firstGate.promise;
    } else {
      secondStarted.resolve(undefined);
      await secondGate.promise;
    }
    events.push(`turn-complete:${text}`);
    yield { type: 'done', fullText: text };
  });
  const announceGate = deferred<void>();
  const dialog = makeDialog(t, clock, {
    engine,
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
      onTurnStart: (text) => { events.push(`turn-start:${text}`); },
    },
    speakAnnounce: async () => {
      events.push('announce-start');
      await announceGate.promise;
      events.push('announce-end');
      return 'spoken';
    },
  });

  dialog.dispatch({ type: 'utterance', text: '第一轮' });
  await firstStarted.promise;
  dialog.dispatch({ type: 'utterance', text: '第二轮' });
  dialog.enqueueAnnounce({ speech: '后台公告' });
  await clock.runUntil(ANNOUNCE_QUIET_MS);

  firstGate.resolve(undefined);
  await secondStarted.promise;
  await clock.drain();
  assert.deepEqual(events.filter((event) => event.startsWith('turn-start:')), [
    'turn-start:第一轮',
    'turn-start:第二轮',
  ]);
  assert.equal(events.includes('announce-start'), false);

  secondGate.resolve(undefined);
  await clock.drain();
  assert.ok(events.indexOf('turn-complete:第一轮') < events.indexOf('turn-start:第二轮'));
  assert.ok(events.indexOf('turn-complete:第二轮') < events.indexOf('announce-start'));
  announceGate.resolve(undefined);
  await clock.drain();
  assert.equal(events.at(-1), 'announce-end');
});

test('S2.2 被作废的排队轮在串行队列跳过后不会饿死待播公告', async (t) => {
  const clock = new VirtualClock();
  const firstGate = deferred<void>();
  const firstStarted = deferred<void>();
  let engineRuns = 0;
  let announcements = 0;
  const engine = controlledEngine(async function* (text) {
    engineRuns += 1;
    if (text === '在途轮') {
      firstStarted.resolve(undefined);
      yield { type: 'audio', pcm: Buffer.from([1, 0]), sampleRate: 24_000 };
      await firstGate.promise;
    }
    yield { type: 'done', fullText: text };
  });
  const dialog = makeDialog(t, clock, {
    engine,
    speakAnnounce: async () => { announcements += 1; return 'spoken'; },
  });

  dialog.dispatch({ type: 'utterance', text: '在途轮' });
  await firstStarted.promise;
  await clock.drain();
  assert.equal(dialog.core.phase, 'speaking');
  const queuedEffects = dialog.dispatch({ type: 'utterance', text: '应被作废的排队轮' });
  const queuedTurn = queuedEffects.find((effect) => effect.type === 'turn');
  assert.ok(queuedTurn);
  dialog.dispatch({ type: 'partial', text: '新的插话' });
  assert.equal(dialog.core.fsm.isStale(queuedTurn.ticket), true, '插话使已排队票据变成 stale');
  dialog.enqueueAnnounce({ speech: '排队轮跳过后仍要播的公告' });
  await clock.runUntil(ANNOUNCE_QUIET_MS);

  firstGate.resolve(undefined);
  await clock.drain();
  assert.equal(engineRuns, 1, 'stale 排队轮必须在进入 TurnRunner 前跳过');
  assert.equal(announcements, 1, '串行队列归零并回到 listening 后公告正常放出');
  assert.equal(dialog.core.phase, 'listening');
});

test('S2.2 被取消的排队拍照在串行队列归零后补刷待播公告', async (t) => {
  const clock = new VirtualClock();
  const firstGate = deferred<void>();
  const firstStarted = deferred<void>();
  let announcements = 0;
  const captureRequests: string[] = [];
  const engine = controlledEngine(async function* (text) {
    if (text === '在途轮') {
      firstStarted.resolve(undefined);
      yield { type: 'audio', pcm: Buffer.from([1, 0]), sampleRate: 24_000 };
      await firstGate.promise;
    }
    yield { type: 'done', fullText: text };
  });
  const dialog = makeDialog(t, clock, {
    caps: { ...DIALOG_CAPABILITIES, capture: { detail: { needsUser: false } } },
    engine,
    env: {
      call: (call) => {
        if (call.op === 'capture') captureRequests.push(call.id);
        return true;
      },
      assemble: () => {},
      end: () => {},
    },
    speakAnnounce: async () => { announcements += 1; return 'spoken'; },
  });

  dialog.dispatch({ type: 'utterance', text: '在途轮' });
  await firstStarted.promise;
  await clock.drain();
  assert.equal(dialog.core.phase, 'speaking');

  dialog.enqueueAnnounce({ speech: '拍照取消后仍要播的公告' });
  dialog.dispatch({ type: 'partial', text: '新的插话' });
  assert.equal(dialog.core.phase, 'listening');
  const captureEffects = dialog.dispatch({ type: 'utterance', text: '帮我看清楚上面的字' });
  assert.ok(captureEffects.some((effect) => effect.type === 'capture'), '识图定稿应排入 capture effect');
  assert.equal(dialog.core.phase, 'awaiting_shot');

  dialog.dispatch({ type: 'utterance', text: '嗯嗯' });
  assert.equal(dialog.core.phase, 'listening', '纯语气词取消待拍请求且不新建轮次');
  await clock.runUntil(ANNOUNCE_QUIET_MS);
  assert.equal(announcements, 0, '第一轮与排队拍照尚未结束时不抢播公告');

  firstGate.resolve(undefined);
  await clock.drain();
  assert.deepEqual(captureRequests, [], '已取消的排队拍照必须在 photos.request 前跳过');
  assert.equal(announcements, 1, '串行队列归零并回到 listening 后自动放出公告');
  assert.equal(dialog.core.phase, 'listening');
});

test('S2.3 没有下一轮排队时，单轮收尾立即放出积压公告', async (t) => {
  const clock = new VirtualClock();
  const gate = deferred<void>();
  const started = deferred<void>();
  const order: string[] = [];
  const engine = controlledEngine(async function* (text) {
    started.resolve(undefined);
    await gate.promise;
    order.push('turn-complete');
    yield { type: 'done', fullText: text };
  });
  const dialog = makeDialog(t, clock, {
    engine,
    speakAnnounce: async () => { order.push('announce-start'); return 'spoken'; },
  });

  dialog.dispatch({ type: 'utterance', text: '唯一一轮' });
  await started.promise;
  dialog.enqueueAnnounce({ speech: '轮末公告' });
  await clock.runUntil(ANNOUNCE_QUIET_MS);
  gate.resolve(undefined);
  await clock.drain();

  assert.deepEqual(order, ['turn-complete', 'announce-start']);
});

const F1_REPORT = '第一部分交代背景，第二部分记录核对结果，第三部分保留完整结论供再次播报。';
const F1_QUERY = '核对一份后台报告';
const F1_TASK = { taskId: 'f1-background-task', attemptId: 'f1-attempt' } as const;

function audioAnswer(transcript: string): AgentAudioAnswer {
  return {
    chunks: (async function* () { yield Buffer.from([1, 0]); })(),
    sampleRate: 24_000,
    transcript: () => transcript,
  };
}

function makeScheduler(clock: VirtualClock, options: {
  readonly speakAnnounce: (item: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'>;
  readonly shouldSkipAnnounce?: (item: AnnounceItem) => boolean;
  readonly foregroundPhase?: () => string;
}) {
  return new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: options.foregroundPhase ?? (() => 'listening'),
    speakAnnounce: options.speakAnnounce,
    ...(options.shouldSkipAnnounce === undefined ? {} : { shouldSkipAnnounce: options.shouldSkipAnnounce }),
    allowTtsFallback: false,
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
}

test('S3.1 在途续播重入同 announceId 时保留队列项并在安静窗后结清 Outbox', async (t) => {
  const clock = new VirtualClock(100_000);
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const orch = new LiveOrchestrator({
    ledger,
    now: () => clock.now(),
    inner: { name: 'f1-live', async reply() { return { text: '', speech: '' }; } },
  });
  t.after(() => { orch.dispose(); });

  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => audioAnswer(F1_REPORT),
    answerFromText: () => audioAnswer(F1_REPORT),
    discard: () => {},
    enqueueSpeech: () => audioAnswer(F1_REPORT),
    canSpeakBackground: () => true,
    updateDynamicContext: () => {},
  };
  orch.attachAudioLane(lane);

  ledger.create({ ...F1_TASK, query: F1_QUERY, source: 'tool_call', silent: false });
  ledger.start(F1_TASK.taskId, F1_TASK.attemptId);
  const recorded = ledger.recordResult(F1_TASK.taskId, F1_TASK.attemptId, {
    attemptId: F1_TASK.attemptId,
    status: 'completed',
    summary: F1_REPORT,
    query: F1_QUERY,
  }, { maxEarlyRetries: 0 });
  assert.equal(recorded.outcome, 'recorded');
  assert.ok(recorded.announcement);

  const firstPlayback = deferred<{
    readonly interrupted: boolean;
    readonly transcript: string;
    readonly spokenBytes: number;
    readonly spokenMs: number;
    readonly totalMs: number;
  }>();
  const firstStarted = deferred<void>();
  const firstReturned = deferred<'spoken' | 'defer' | 'fallback'>();
  const spokenItems: AnnounceItem[] = [];
  const reentryHistory: Array<{
    readonly status: string;
    readonly interrupted: string | undefined;
    readonly progress: string | undefined;
    readonly resumedReason: string | undefined;
  }> = [];
  let playCount = 0;
  const scheduler = makeScheduler(clock, {
    shouldSkipAnnounce: (item) => orch.shouldSkipBackgroundReport(item),
    speakAnnounce: async (item) => {
      spokenItems.push(item);
      const currentPlay = ++playCount;
      const outcome = await orch.speakBackgroundReport(item, async (answer) => {
        if (currentPlay === 1) {
          firstStarted.resolve(undefined);
          return firstPlayback.promise;
        }
        return {
          interrupted: false,
          transcript: answer.transcript(),
          spokenBytes: 30_000 * 48,
          spokenMs: 30_000,
          totalMs: 30_000,
        };
      });
      if (currentPlay === 1) firstReturned.resolve(outcome);
      return outcome;
    },
  });
  t.after(() => scheduler.dispose());

  orch.setTaskReporter((report) => {
    if (report.announceId !== undefined) {
      const persisted = ledger.outbox.get(report.announceId);
      const interrupted = persisted?.attempts.at(-2)?.outcome;
      const resumed = persisted?.attempts.at(-1)?.outcome;
      reentryHistory.push({
        status: persisted?.status ?? 'missing',
        interrupted: interrupted?.kind,
        progress: interrupted?.kind === 'interrupted' ? interrupted.progress : undefined,
        resumedReason: resumed?.kind === 'resumed' ? resumed.reason : undefined,
      });
    }
    scheduler.enqueue({
      ...(report.announceId === undefined ? {} : { announceId: report.announceId }),
      ...(report.sourceRefs === undefined ? {} : { sourceRefs: report.sourceRefs }),
      taskId: report.taskId,
      ...(report.attemptId === undefined ? {} : { attemptId: report.attemptId }),
      speech: report.verbatim ?? report.summary,
      query: report.query,
      ...(report.verbatim === undefined ? {} : { verbatim: true }),
    });
  });
  const announcement = recorded.announcement;
  assert.ok(announcement);
  scheduler.enqueue({
    announceId: announcement.announceId,
    sourceRefs: announcement.sourceRefs,
    taskId: F1_TASK.taskId,
    attemptId: F1_TASK.attemptId,
    speech: announcement.payload.speech,
    query: announcement.payload.query,
  });
  assert.equal(ledger.outbox.listPending().length, 1);
  await firstStarted.promise;

  assert.equal(orch.resumeAfterInquiry(), null, '在途自动续播等当前投递落盘后接手');
  scheduler.noteUserSpeech(true);
  firstPlayback.resolve({
    interrupted: true,
    transcript: F1_REPORT,
    spokenBytes: 7_000 * 48,
    spokenMs: 7_000,
    totalMs: 30_000,
  });
  assert.equal(await firstReturned.promise, 'spoken');
  await clock.drain();

  const partiallyDelivered = ledger.outbox.get(announcement.announceId);
  assert.equal(partiallyDelivered?.status, 'pending', '挂起的追问续播已把部分公告迁回待播');
  assert.deepEqual(reentryHistory, [{
    status: 'pending',
    interrupted: 'interrupted',
    progress: 'early',
    resumedReason: 'inquiry_resume',
  }], '重入前记录了 early interrupted，随后同步迁回 pending');
  assert.deepEqual(spokenItems.map((item) => item.speech), [F1_REPORT]);
  await clock.runUntil(100_000 + ANNOUNCE_QUIET_MS - 1);
  assert.equal(playCount, 1);
  await clock.runUntil(100_000 + ANNOUNCE_QUIET_MS);

  assert.equal(playCount, 2);
  assert.deepEqual(spokenItems.map((item) => item.speech), [F1_REPORT, F1_REPORT]);
  assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'delivered');
  assert.deepEqual(ledger.outbox.listPending(), []);
});

test('S3.2 在途重复入队遇到已结算 announceId 时静默丢弃', async (t) => {
  const clock = new VirtualClock();
  const active = deferred<void>();
  const started = deferred<void>();
  let shouldSkip = false;
  let speakCount = 0;
  const item: AnnounceItem = { announceId: 'f1-delivered-id', speech: '只播一次' };
  const scheduler = makeScheduler(clock, {
    shouldSkipAnnounce: () => shouldSkip,
    speakAnnounce: async () => {
      speakCount += 1;
      started.resolve(undefined);
      await active.promise;
      shouldSkip = true;
      return 'spoken';
    },
  });
  t.after(() => scheduler.dispose());

  scheduler.enqueue(item);
  await started.promise;
  scheduler.enqueue({ ...item, speech: '同身份的重复内容' });
  active.resolve(undefined);
  await clock.drain();

  assert.equal(speakCount, 1);
  assert.equal(scheduler.pendingCount, 0);
});

test('S3.2 回调重入写入新版同 announceId 时丢弃旧 pendingReenqueue', async (t) => {
  const clock = new VirtualClock();
  const active = deferred<void>();
  const started = deferred<void>();
  const oldItem: AnnounceItem = { announceId: 'dup-reentry', speech: '旧版正文' };
  const newItem: AnnounceItem = { announceId: 'dup-reentry', speech: '新版正文' };
  const spoken: string[] = [];
  let firstAttemptReturned = false;
  let reentered = false;
  let skipCalls = 0;
  const scheduler = makeScheduler(clock, {
    shouldSkipAnnounce: (candidate) => {
      skipCalls += 1;
      if (firstAttemptReturned && !reentered) {
        reentered = true;
        scheduler.enqueue(newItem);
      }
      return false;
    },
    speakAnnounce: async (candidate) => {
      spoken.push(candidate.speech);
      if (spoken.length === 1) {
        started.resolve(undefined);
        await active.promise;
        firstAttemptReturned = true;
      }
      return 'spoken';
    },
  });
  t.after(() => scheduler.dispose());

  scheduler.enqueue(oldItem);
  await started.promise;
  scheduler.enqueue({ ...oldItem, speech: '旧版正文的在途重入' });
  active.resolve(undefined);
  await clock.drain();

  assert.equal(reentered, true);
  assert.ok(skipCalls >= 2, '活动结算与新版重播都经过 shouldSkipAnnounce');
  assert.deepEqual(spoken, ['旧版正文', '新版正文']);
  assert.equal(scheduler.pendingCount, 0);
});

for (const invalidation of ['clear', 'drainUnsent', 'dispose'] as const) {
  test(`S3.3 ${invalidation} 使在途重入槽失效，迟到结局不复活公告`, async (t) => {
    const clock = new VirtualClock();
    const active = deferred<void>();
    const started = deferred<void>();
    let speakCount = 0;
    const item: AnnounceItem = { announceId: `f1-${invalidation}`, speech: '活动公告' };
    const scheduler = makeScheduler(clock, {
      shouldSkipAnnounce: () => false,
      speakAnnounce: async () => {
        speakCount += 1;
        started.resolve(undefined);
        await active.promise;
        return 'spoken';
      },
    });
    t.after(() => scheduler.dispose());

    scheduler.enqueue(item);
    await started.promise;
    scheduler.enqueue({ ...item, speech: '待重入公告' });
    if (invalidation === 'clear') scheduler.clear();
    if (invalidation === 'drainUnsent') {
      assert.deepEqual(scheduler.drainUnsent(), [item]);
    }
    if (invalidation === 'dispose') scheduler.dispose();
    active.resolve(undefined);
    await clock.drain(() => !scheduler.busy);

    assert.equal(speakCount, 1);
    assert.equal(scheduler.pendingCount, 0);
  });
}

test('S3.3 无 shouldSkipAnnounce 时在途同 ID 与队列内重复仍严格去重', async (t) => {
  const clock = new VirtualClock();
  let foregroundPhase = 'thinking';
  let speakCount = 0;
  const item: AnnounceItem = { announceId: 'f1-dedup', speech: '唯一公告' };
  const scheduler = makeScheduler(clock, {
    foregroundPhase: () => foregroundPhase,
    speakAnnounce: async () => { speakCount += 1; return 'spoken'; },
  });
  t.after(() => scheduler.dispose());

  scheduler.enqueue(item);
  scheduler.enqueue({ ...item, speech: '队列内重复' });
  assert.equal(scheduler.pendingCount, 1);
  foregroundPhase = 'listening';
  await scheduler.flush();
  await clock.drain();
  assert.equal(speakCount, 1);

  const active = deferred<void>();
  const activeStarted = deferred<void>();
  const activeScheduler = makeScheduler(clock, {
    speakAnnounce: async () => {
      speakCount += 1;
      activeStarted.resolve(undefined);
      await active.promise;
      return 'spoken';
    },
  });
  t.after(() => activeScheduler.dispose());
  activeScheduler.enqueue(item);
  await activeStarted.promise;
  activeScheduler.enqueue({ ...item, speech: '在途重复' });
  active.resolve(undefined);
  await clock.drain();
  assert.equal(speakCount, 2, '没有 shouldSkipAnnounce 的旧调用方继续忽略在途重复');
});

test('S4.1 默认本机 MCP 服务白名单固定且不可变', () => {
  assert.deepEqual(guard.DEFAULT_ALLOWED_MCP_SERVERS, ['camera', 'session', 'memory', 'sessions']);
  assert.equal(Object.isFrozen(guard.DEFAULT_ALLOWED_MCP_SERVERS), true);
});

test('S4.3 主对话直接放行本机记忆与会话检索工具', () => {
  const localTools = ['mcp__memory__remember', 'mcp__sessions__search_sessions'];
  for (const name of localTools) {
    assert.equal(guard.evaluateMainAgentMcpGuard({ name }), undefined, `${name} 属于本机记忆能力`);
  }
});

test('S4.3 memory 与 sessions 工具从主对话外部 MCP 拒绝目录中排除', () => {
  const localTools = ['mcp__memory__remember', 'mcp__sessions__search_sessions'];
  assert.deepEqual(
    guard.collectExternalMcpTools([
      ...localTools.map((name) => ({ name })),
      { name: 'mcp__camera__take_photo' },
      { name: 'mcp__session__end_session' },
      { name: 'mcp__jio__jio_sw_1' },
      { name: 'mcp__search__web_lookup' },
    ]),
    {
      toolNames: ['mcp__jio__jio_sw_1', 'mcp__search__web_lookup'],
      serverNames: ['jio', 'search'],
    },
  );
});

test('S4.3 其余外部 MCP 仍拒绝主对话并放行子代理', () => {
  for (const name of ['mcp__jio__jio_sw_1', 'mcp__search__web_lookup']) {
    const refusal = guard.evaluateMainAgentMcpGuard({ name });
    assert.ok(refusal?.includes('subagent'), `主对话应拒绝 ${name}`);
    assert.equal(
      guard.evaluateMainAgentMcpGuard({ name, agent: { session: { header: { origin: 'subagent' } } } }),
      undefined,
      `子代理应放行 ${name}`,
    );
  }
});

test('S4.2 Cordis profile 守卫严格配置四个本机服务', () => {
  const profile = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const sections = profile.split(/\n(?=- )/u).filter((section) => section.trim() !== '');
  const guardSection = sections.find((section) => section.includes('id: mcp-subagent-guard'));
  assert.ok(guardSection);
  assert.equal(
    guardSection.trimEnd(),
    [
      '- insert:',
      '    - id: mcp-subagent-guard',
      "      name: './mcp-subagent-guard.mjs'",
      '      config:',
      '        allowedServers:',
      '          - camera',
      '          - session',
      '          - memory',
      '          - sessions',
    ].join('\n'),
  );
});

test('S4.2 personaPrefix 与 personaSuffix 一致保留本机工具和 subagent 边界', () => {
  const profile = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const sections = profile.split(/\n(?=- )/u).filter((section) => section.trim() !== '');
  const systemBlock = sections.find((section) => section.includes('- id: system-prompt')) ?? '';
  const prefixMatch = systemBlock.match(/personaPrefix:\s*\|-\n([\s\S]*?)(?=\n\s+personaSuffix:\s*\|-)/u);
  const suffixMatch = systemBlock.match(/personaSuffix:\s*\|-\n([\s\S]*?)$/u);
  assert.ok(prefixMatch, 'personaPrefix 保留本机设备、会话與记忆工具例外');
  assert.ok(suffixMatch, 'personaSuffix 保留近因 MCP 调用规则');
  const prefix = prefixMatch[1] ?? '';
  const suffix = suffixMatch[1] ?? '';
  for (const tool of ['take_photo', 'end_session', 'remember', 'search_sessions']) {
    assert.ok(prefix.includes(tool), `personaPrefix 应放行 ${tool}`);
  }
  for (const server of ['camera', 'session', 'memory', 'sessions']) {
    assert.ok(suffix.includes(`mcp__${server}__*`), `personaSuffix 应放行 mcp__${server}__*`);
  }
  assert.match(suffix, /外部 `mcp__\*` 工具不得直接调用[\s\S]{0,80}subagent/iu);
  assert.match(prefix, /外部查询[^\n]*subagent/iu);
});
