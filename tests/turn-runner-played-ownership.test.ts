/**
 * 无轮次号的 `played` 回执必须绑定到「真正属于它的那一轮」。
 *
 * 线协议里的 `played` 只有 `{kind:'played'}`，没有轮次号。TurnRunner 只能按
 * 「这一轮有没有已经产生播放事实」来判断归属：上一轮已经结束、下一轮还没出声时
 * 收到的回执，只可能是上一轮的迟到回执，不能拿来结束/结算下一轮。
 *
 * 这三条是最小行为契约：
 * 1. 上一轮迟到的 `played` 不得被下一轮认领：不得计入下一轮 `played_ms`，
 *    也不得把下一轮的 `estimate + grace` 等待提前结束；
 * 2. 当前轮出声之后的合法 `played` 仍然生效（估算时长是下限，回执可以延后）；
 * 3. `deviceReportsPlayed=false` 的设备仍走原来的估算路径，不因这次归属修正回归。
 *
 * 时间全部走 {@link VirtualClock}：不睡墙钟，也不靠真实播放进度。断言只使用
 * 已下发字节对应的媒体时长，不把「回执晚到」夸大成「一定截断」。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DialogFsm } from '../src/dialog-fsm.ts';
import type { EngineEvent, FastVoiceEngine } from '../src/engine-contract.ts';
import { EVENTS } from '../src/events.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';
import { TurnRunner } from '../src/turn-runner.ts';

/** 1 秒、24 kHz、16 bit 的下行音频；播放等待的估算值与媒体游标都认它 */
const AUDIO_MS = 1_000;
const AUDIO_BYTES = Buffer.alloc(AUDIO_MS * 24_000 / 1_000 * 2, 1);

/** 有 `played` 能力的设备，估算时长之后最多再等这么久 */
const GRACE_MS = 400;

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** 一轮最小引擎：首块音频 + 结束事件。`no === 2` 时先停在 gate 上，模拟下一轮还没出声。 */
function engineWithSecondTurnGate(gate: Deferred): FastVoiceEngine {
  return {
    mode: 'cascade',
    isHealthy: () => true,
    abortSpeculation: () => {},
    async *respond(turn) {
      if (turn.no === 2) {
        await gate.promise;
      }
      yield { type: 'meta', path: 'fast' };
      yield { type: 'audio', pcm: AUDIO_BYTES, sampleRate: 24_000 };
      yield { type: 'done', fullText: '好。', speech: '好。' };
    },
  };
}

/** 每轮都立刻出声的最小引擎 */
function immediateEngine(): FastVoiceEngine {
  return {
    mode: 'cascade',
    isHealthy: () => true,
    abortSpeculation: () => {},
    async *respond(): AsyncIterable<EngineEvent> {
      yield { type: 'meta', path: 'fast' };
      yield { type: 'audio', pcm: AUDIO_BYTES, sampleRate: 24_000 };
      yield { type: 'done', fullText: '好。', speech: '好。' };
    },
  };
}

interface Harness {
  readonly runner: TurnRunner;
  readonly fsm: DialogFsm;
  readonly clock: VirtualClock;
  readonly reports: Array<Record<string, unknown>>;
  /** 每轮 finally 的虚拟时刻（`onTurnFinished` 不带轮次号，按调用顺序放） */
  readonly finishedAt: number[];
}

function harness(options: {
  readonly engine: FastVoiceEngine;
  readonly deviceReportsPlayed: boolean;
  readonly playedGraceMs?: number;
}): Harness {
  const clock = new VirtualClock();
  const reports: Array<Record<string, unknown>> = [];
  const finishedAt: number[] = [];
  const fsm = new DialogFsm(() => {}, { now: () => clock.now() });
  const agent: AgentProvider = {
    name: 'fake',
    reply: async () => { throw new Error('注入了引擎就不该调用 agent.reply'); },
  };
  const tts: TtsProvider = {
    name: 'fake',
    sampleRate: 24_000,
    async *synthesize() { yield AUDIO_BYTES; },
  };
  const runner = new TurnRunner({
    clock,
    agent,
    tts,
    downlink: { sendAudio: () => {}, sendControl: () => {} },
    fsm,
    playbackTailMs: 0,
    engine: options.engine,
    deviceReportsPlayed: options.deviceReportsPlayed,
    ...(options.playedGraceMs === undefined ? {} : { playedGraceMs: options.playedGraceMs }),
    onEvent: (name, data) => {
      if (name === EVENTS.turnReport) {
        reports.push(data ?? {});
      }
    },
    onTurnFinished: () => { finishedAt.push(clock.now()); },
    log: () => {},
  });
  return { runner, fsm, clock, reports, finishedAt };
}

function reportOf(h: Harness, turn: number): Record<string, unknown> {
  const found = h.reports.filter((report) => report['turn'] === turn);
  assert.equal(found.length, 1, `第 ${turn} 轮必须恰好一条 turn.report，实际 ${found.length}`);
  return found[0]!;
}

test('上一轮迟到 played 不得跨轮认领：不改下一轮 grace / played_ms / 结算', async () => {
  const gate = deferred();
  const h = harness({
    engine: engineWithSecondTurnGate(gate),
    deviceReportsPlayed: true,
    playedGraceMs: GRACE_MS,
  });

  // 第一轮：有声、没人回执 → 等满估算 + grace，`played_ms` 必须是 null。
  const first = h.runner.run('第一轮');
  await h.clock.drain();
  await h.clock.runUntil(AUDIO_MS + GRACE_MS + 100);
  await first;
  assert.equal(reportOf(h, 1)['played_ms'], null, '第一轮没有合法回执');
  assert.equal(h.fsm.runtime.state.playback.playedAtMs, null, '第一轮结束后播放区已清空');

  // 第二轮：已开轮，但引擎停在 gate 上，还没发出任何音频。
  const start2 = h.clock.now();
  const second = h.runner.run('第二轮');
  await h.clock.drain();
  assert.equal(h.fsm.runtime.state.playback.ticket?.no, 2, '第二轮已经开轮');
  assert.equal(h.fsm.runtime.state.playback.firstAudioAtMs, null, '第二轮还没出声');

  // 上一轮的 played 此刻才到。它没有轮次号，但本轮一个字节都还没发；
  // 因此它只能是上一轮的迟到回执，不能算到第二轮头上。
  // 下面只断言可观察结果：下一轮的等待窗口、报告与结算。
  h.runner.devicePlayed();

  gate.resolve();
  await h.clock.drain();
  await h.clock.runUntil(start2 + AUDIO_MS + GRACE_MS + 200);
  const result = await second;
  assert.ok(result);

  // 没有第二轮的合法回执时，估算 + grace 是完整的等待窗口。
  const elapsed = h.finishedAt[1]! - start2;
  assert.ok(
    elapsed >= AUDIO_MS + GRACE_MS - 50,
    `上一轮回执把第二轮的 grace 吃掉了：实际 ${elapsed} ms`,
  );

  const report = reportOf(h, 2);
  assert.equal(report['played_ms'], null, '上一轮回执不得计入第二轮的 played_ms');
  // 整段 1 s 音频都已下发，等待也足够：按媒体时间应判听全，不能因为回执晚到就夸大成截断。
  assert.equal(report['truncated'], false, '不能把「回执归属」写成「必然截断」');
  assert.equal(report['inject'], 'spoken');
  assert.equal(report['heard_ms'], AUDIO_MS);

  const settled = h.fsm.runtime.state.ledger.lastSettled;
  assert.equal(settled?.ticket.no, 2);
  assert.equal(settled?.outcome.truncated, false, '结算仍按媒体时间，而不是迟到回执');
  assert.equal(settled?.inject, 'spoken');
  assert.equal(settled?.outcome.heardMs, AUDIO_MS);
});

test('当前轮出声后的合法 played 仍然生效：估算时长是下限，回执可以延后', async () => {
  const h = harness({
    engine: immediateEngine(),
    deviceReportsPlayed: true,
    playedGraceMs: GRACE_MS,
  });

  // 先跑完一轮（没有回执），让合法回执发生在一个**后续轮**上：
  // 只对第一轮生效的修法不能算通过。
  const first = h.runner.run('第一轮');
  await h.clock.drain();
  await h.clock.runUntil(AUDIO_MS + GRACE_MS + 100);
  await first;

  const started = h.clock.now();
  const pending = h.runner.run('第二轮');
  await h.clock.drain();
  assert.equal(h.fsm.runtime.state.playback.firstAudioAtMs, started, '首块音频已经下发');

  // 越过估算时长但仍在上限之内：此时到的回执合法，应让本轮尽快收尾。
  await h.clock.runUntil(started + AUDIO_MS + 200);
  h.runner.devicePlayed();

  await h.clock.runUntil(started + AUDIO_MS + GRACE_MS + 200);
  const result = await pending;
  assert.ok(result);

  const elapsed = h.finishedAt[1]! - started;
  assert.ok(elapsed >= AUDIO_MS, `不能早于估算时长收尾，实际 ${elapsed} ms`);
  assert.ok(
    elapsed < AUDIO_MS + GRACE_MS,
    `合法回执没有生效，白等满了上限：实际 ${elapsed} ms`,
  );

  const report = reportOf(h, 2);
  const playedMs = report['played_ms'];
  assert.equal(typeof playedMs, 'number', '合法回执必须落进 played_ms');
  assert.ok((playedMs as number) >= AUDIO_MS, `played_ms 不能少于媒体时长，实际 ${String(playedMs)}`);
  assert.equal(report['truncated'], false);
});

test('deviceReportsPlayed=false 不回归：仍按估算媒体时长收尾，played_ms 为 null', async () => {
  const h = harness({
    engine: immediateEngine(),
    deviceReportsPlayed: false,
  });

  const started = h.clock.now();
  const pending = h.runner.run('你好');
  await h.clock.drain();
  await h.clock.runUntil(started + AUDIO_MS + 500);
  const result = await pending;
  assert.ok(result);

  const elapsed = h.finishedAt[0]! - started;
  assert.ok(elapsed >= AUDIO_MS - 50, `没有 played 也要等估算时长，实际 ${elapsed} ms`);
  assert.ok(elapsed < AUDIO_MS + 300, `不该凭空多等 grace，实际 ${elapsed} ms`);

  const report = reportOf(h, 1);
  assert.equal(report['played_ms'], null, '没有设备回执就没有 played_ms');
  assert.equal(report['truncated'], false);
  assert.equal(report['inject'], 'spoken');
});