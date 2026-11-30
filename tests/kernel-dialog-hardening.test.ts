import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DialogRuntime } from '../src/app/dialog.ts';
import { asTurnGen, asTurnNo } from '../src/causal.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import {
  initialKernelState,
  reduceKernel,
  type KernelEvent,
  type TurnTicket,
} from '../src/kernel.ts';
import {
  KernelRuntime,
  type KernelPorts,
} from '../src/kernel-runtime.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';
import type { DownlinkSink } from '../src/transport.ts';

const ticket = (no: number, gen: number): TurnTicket => ({
  no: asTurnNo(no),
  gen: asTurnGen(gen),
});

test(
  '迟到的 turnEnded 不会覆盖后续轮次的播放区或结算账本',
  { timeout: 10_000 },
  () => {
    const eventsThroughTurnB: KernelEvent[] = [
      { type: 'beginTurn', atMs: 1000 },
      { type: 'audioStarted', ticket: ticket(1, 0) },
      { type: 'audioSent', mediaMs: 1200, atMs: 1100 },
      { type: 'bargeIn', why: '用户插话', atMs: 1200 },
      { type: 'beginTurn', atMs: 2000 },
      { type: 'audioStarted', ticket: ticket(2, 1) },
      { type: 'audioSent', mediaMs: 4000, atMs: 2200 },
      { type: 'audioDone', ticket: ticket(2, 1) },
      { type: 'turnEnded', ticket: ticket(2, 1), atMs: 4500 },
    ];
    const afterTurnB = reduceKernel(initialKernelState(), eventsThroughTurnB);
    const afterTurnC = reduceKernel(afterTurnB.state, [
      { type: 'beginTurn', atMs: 4600 },
      { type: 'audioStarted', ticket: ticket(3, 1) },
      { type: 'audioSent', mediaMs: 3000, atMs: 5000 },
    ]);
    const result = reduceKernel(afterTurnC.state, [
      { type: 'turnEnded', ticket: ticket(1, 0), atMs: 6000 },
    ]);

    assert.deepEqual(afterTurnB.state.ledger.lastSettled?.ticket, ticket(2, 1));
    assert.deepEqual(afterTurnC.state.playback.ticket, ticket(3, 1));
    assert.equal(afterTurnC.state.playback.sentMediaMs, 3000);
    assert.equal(afterTurnC.state.playback.firstAudioAtMs, 5000);

    assert.deepEqual(result.state.playback, afterTurnC.state.playback);
    assert.deepEqual(result.state.ledger.lastSettled, afterTurnC.state.ledger.lastSettled);
  },
);

test(
  '纯 reduce 对同一票据的 bargeIn 与迟到 turnEnded 保留两条相同的结算意图',
  { timeout: 10_000 },
  () => {
    const result = reduceKernel(initialKernelState(), [
      { type: 'beginTurn', atMs: 1000 },
      { type: 'audioStarted', ticket: ticket(1, 0) },
      { type: 'audioSent', mediaMs: 1200, atMs: 1100 },
      { type: 'bargeIn', why: '用户插话', atMs: 1200 },
      { type: 'turnEnded', ticket: ticket(1, 0), atMs: 1300 },
    ]);
    const settlements = result.effects.filter((effect) => effect.type === 'settleTurn');

    assert.equal(settlements.length, 2);
    assert.deepEqual(settlements[0], settlements[1]);
  },
);

test(
  'dispatchAndApply 先执行事件副作用，并以 FIFO 顺序通知重入转移',
  { timeout: 10_000 },
  () => {
    const trace: string[] = [];
    const ports: KernelPorts = {
      stopDeviceAudio: () => { trace.push('effect:stopDeviceAudio'); },
      invalidateTurn: () => { trace.push('effect:invalidateTurn'); },
      abortEngine: () => { trace.push('effect:abortEngine'); },
      settleTurn: () => { trace.push('effect:settleTurn'); },
    };
    const runtime = new KernelRuntime(initialKernelState(), ports);

    runtime.dispatchAndApply({ type: 'beginTurn', atMs: 1000 });
    const firstTicket = runtime.state.dialog.ticket!;
    runtime.dispatchAndApply({ type: 'audioStarted', ticket: firstTicket });
    runtime.dispatchAndApply({ type: 'audioSent', mediaMs: 1200, atMs: 1100 });

    runtime.subscribe((_prev, _next, event) => {
      trace.push(`L1:${event.type}`);
      if (event.type === 'bargeIn' && runtime.state.dialog.phase === 'listening') {
        runtime.dispatchAndApply({ type: 'beginTurn', atMs: 2200 });
      }
    });
    runtime.subscribe((_prev, _next, event) => {
      trace.push(`L2:${event.type}`);
    });

    runtime.dispatchAndApply({ type: 'bargeIn', why: '用户插话', atMs: 2000 });

    assert.deepEqual(
      trace.filter((item) => item.startsWith('effect:')),
      [
        'effect:stopDeviceAudio',
        'effect:invalidateTurn',
        'effect:abortEngine',
        'effect:settleTurn',
      ],
    );
    assert.ok(
      trace.indexOf('effect:settleTurn') < trace.indexOf('L1:bargeIn'),
      '轮次 A 的全部端口副作用应先于外层观察者 L1 通知执行',
    );
    assert.ok(
      trace.indexOf('L1:bargeIn') < trace.indexOf('L1:beginTurn'),
      '外层 bargeIn 通知应先于重入的 beginTurn 通知',
    );
    assert.deepEqual(
      trace.filter((item) => item.startsWith('L2:')),
      ['L2:bargeIn', 'L2:beginTurn'],
    );
  },
);

test(
  'dispatch 即使绑定端口也只推演，不执行副作用',
  { timeout: 10_000 },
  () => {
    const calls: string[] = [];
    const ports: KernelPorts = {
      stopDeviceAudio: () => { calls.push('stopDeviceAudio'); },
      invalidateTurn: () => { calls.push('invalidateTurn'); },
      abortEngine: () => { calls.push('abortEngine'); },
      settleTurn: () => { calls.push('settleTurn'); },
    };
    const runtime = new KernelRuntime(initialKernelState(), ports);

    runtime.dispatch({ type: 'beginTurn', atMs: 1000 });
    const currentTicket = runtime.state.dialog.ticket!;
    runtime.dispatch({ type: 'audioStarted', ticket: currentTicket });
    runtime.dispatch({ type: 'audioSent', mediaMs: 1000, atMs: 1100 });
    const effects = runtime.dispatch({ type: 'bargeIn', why: '用户插话', atMs: 1200 });

    assert.deepEqual(
      effects.map((effect) => effect.type),
      ['stopDeviceAudio', 'invalidateTurn', 'abortEngine', 'settleTurn'],
    );
    assert.deepEqual(calls, []);
  },
);

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

const DOWNLINK: DownlinkSink = {
  sendAudio: () => {},
  sendControl: () => {},
};

const TTS: TtsProvider = {
  name: 'fake',
  sampleRate: 24_000,
  async *synthesize() {
    yield Buffer.alloc(2);
  },
};

function makeDialogRuntime(agent: AgentProvider): DialogRuntime {
  return new DialogRuntime({
    clock: new VirtualClock(),
    caps: CAPS,
    agent,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 100_000,
    confirmTimeoutMs: 100_000,
    playbackTailMs: 0,
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
    },
    log: () => {},
  });
}

test(
  'DialogRuntime 对每张票据只调用一次 reconcileTurnOutcome',
  { timeout: 10_000 },
  () => {
    const reconciled: string[] = [];
    const agent: AgentProvider = {
      name: 'spy',
      reply: async () => ({ text: '答复', speech: '答复' }),
      reconcileTurnOutcome: ({ ticket: settledTicket }) => {
        reconciled.push(`${settledTicket.no}:${settledTicket.gen}`);
      },
    };
    const runtime = makeDialogRuntime(agent);

    try {
      runtime.core.runtime.dispatchAndApply({ type: 'beginTurn', atMs: 1000 });
      const firstTicket = runtime.core.runtime.state.dialog.ticket!;
      runtime.core.runtime.dispatchAndApply({
        type: 'audioStarted',
        ticket: firstTicket,
      });
      runtime.core.runtime.dispatchAndApply({
        type: 'audioSent',
        mediaMs: 1500,
        atMs: 1100,
      });
      runtime.core.runtime.dispatchAndApply({
        type: 'bargeIn',
        why: '用户插话',
        atMs: 1200,
      });
      runtime.core.runtime.dispatchAndApply({
        type: 'turnEnded',
        ticket: firstTicket,
        atMs: 1300,
      });

      runtime.core.runtime.dispatchAndApply({ type: 'beginTurn', atMs: 2000 });
      const secondTicket = runtime.core.runtime.state.dialog.ticket!;
      runtime.core.runtime.dispatchAndApply({
        type: 'audioStarted',
        ticket: secondTicket,
      });
      runtime.core.runtime.dispatchAndApply({
        type: 'audioSent',
        mediaMs: 2400,
        atMs: 2100,
      });
      runtime.core.runtime.dispatchAndApply({
        type: 'audioDone',
        ticket: secondTicket,
      });
      runtime.core.runtime.dispatchAndApply({
        type: 'turnEnded',
        ticket: secondTicket,
        atMs: 4500,
      });

      assert.deepEqual(reconciled, ['1:0', '2:1']);
      assert.equal(reconciled.filter((item) => item === '1:0').length, 1);
      assert.equal(reconciled.filter((item) => item === '2:1').length, 1);
    } finally {
      runtime.dispose();
    }
  },
);

interface CaptureHarness {
  readonly runtime: DialogRuntime;
  readonly captureIds: string[];
  readonly forgetIds: string[];
  readonly replies: string[];
  readonly turnEffects: string[];
}

function makeCaptureHarness(): CaptureHarness {
  const captureIds: string[] = [];
  const forgetIds: string[] = [];
  const replies: string[] = [];
  const turnEffects: string[] = [];
  const agent: AgentProvider = {
    name: 'capture-spy',
    reply: async (userText) => {
      replies.push(userText);
      return { text: '答复', speech: '答复' };
    },
  };
  const runtime = new DialogRuntime({
    clock: new VirtualClock(),
    caps: {
      ...CAPS,
      capture: { detail: { needsUser: false }, glance: { needsUser: false } },
    },
    agent,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 100_000,
    confirmTimeoutMs: 100_000,
    playbackTailMs: 0,
    env: {
      call: (call) => {
        if (call.op === 'capture') {
          captureIds.push(call.id);
        }
        return true;
      },
      assemble: () => {},
      end: () => {},
      forget: (id) => { forgetIds.push(id); },
      onEffect: (effect) => {
        if (effect.type === 'turn') {
          turnEffects.push(`${effect.ticket.no}:${effect.ticket.gen}`);
        }
      },
    },
    log: () => {},
  });

  return { runtime, captureIds, forgetIds, replies, turnEffects };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
}

async function startCapture(harness: CaptureHarness): Promise<string> {
  harness.runtime.dispatch({ type: 'utterance', text: '帮我看清细节' });
  await flushMicrotasks();

  const id = harness.captureIds[0];
  assert.equal(typeof id, 'string', '应下发带 id 的拍照请求');
  return id!;
}

test(
  '拍照票据过期后，迟到照片不会再起一轮',
  { timeout: 10_000 },
  async () => {
    const harness = makeCaptureHarness();

    try {
      const id = await startCapture(harness);
      const newerTicket = harness.runtime.core.fsm.beginTurn();
      assert.ok(newerTicket);
      harness.runtime.core.fsm.audioStarted(newerTicket);
      assert.equal(harness.runtime.core.fsm.bargeIn('用户插话'), true);

      assert.equal(harness.runtime.photos.deliver(id, Buffer.from([0xff, 0xd8, 0xff])), true);
      await flushMicrotasks();

      assert.deepEqual(harness.forgetIds, [id]);
      assert.deepEqual(harness.turnEffects, []);
      assert.deepEqual(harness.replies, []);
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  '连接关闭或释放时的迟到照片不会起轮，完成与 dispose 竞态也不会注入新轮',
  { timeout: 10_000 },
  async () => {
    const disposedHarness = makeCaptureHarness();
    try {
      const id = await startCapture(disposedHarness);
      disposedHarness.runtime.dispose();
      assert.equal(
        disposedHarness.runtime.photos.deliver(id, Buffer.from([0xff, 0xd8, 0xff])),
        true,
      );
      await flushMicrotasks();

      assert.deepEqual(disposedHarness.forgetIds, [id]);
      assert.deepEqual(disposedHarness.turnEffects, []);
      assert.deepEqual(disposedHarness.replies, []);
    } finally {
      disposedHarness.runtime.dispose();
    }

    const closedHarness = makeCaptureHarness();
    try {
      const id = await startCapture(closedHarness);
      closedHarness.runtime.dispatch({ type: 'closed' });
      assert.equal(
        closedHarness.runtime.photos.deliver(id, Buffer.from([0xff, 0xd8, 0xff])),
        true,
      );
      await flushMicrotasks();

      assert.deepEqual(closedHarness.forgetIds, [id]);
      assert.deepEqual(closedHarness.turnEffects, []);
      assert.deepEqual(closedHarness.replies, []);
    } finally {
      closedHarness.runtime.dispose();
    }

    const raceHarness = makeCaptureHarness();
    try {
      const id = await startCapture(raceHarness);
      assert.equal(
        raceHarness.runtime.photos.deliver(id, Buffer.from([0xff, 0xd8, 0xff])),
        true,
      );
      raceHarness.runtime.dispose();
      assert.equal(
        raceHarness.runtime.photos.deliver(id, Buffer.from([0xff, 0xd8, 0xff])),
        true,
      );
      await flushMicrotasks();

      assert.deepEqual(raceHarness.forgetIds, [id]);
      assert.deepEqual(raceHarness.turnEffects, []);
      assert.deepEqual(raceHarness.replies, []);
    } finally {
      raceHarness.runtime.dispose();
    }
  },
);
